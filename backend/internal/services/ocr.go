package services

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"strconv"
	"strings"
	"sync"
	"time"
	_ "time/tzdata"

	"google.golang.org/genai"

	"wattrent/internal/middleware"
	"wattrent/internal/models"
)

// OCRService reads electricity-meter readings via Gemini (AI Studio or Vertex AI).
//
// Why Gemini Flash-Lite over a traditional OCR service:
//   - The "rotor sitting between two digits" case on mechanical meters is
//     handled by the prompt; classic OCR cannot do it.
//   - Gemini's vision understanding handles many meter models, shooting angles
//     and reflections better than a plain cloud OCR.
//   - Free-tier quotas vary by project and model; current API quota errors,
//     rather than a fixed requests-per-day estimate, govern availability.
//
// Image source handling: regardless of whether the backend is Gemini API or
// Vertex, we always send the image as inline bytes. (1) The Gemini Developer
// API cannot read gs:// directly. (2) It keeps both backend code paths uniform.
type OCRService struct {
	client         *genai.Client
	storage        *StorageService
	model          string
	fallbackModels []string
	quotaMu        sync.Mutex
	quotaUntil     map[string]time.Time
	now            func() time.Time
}

const maxOCRModelCalls = 5
const ocrRequestTimeout = 50 * time.Second

func FreeOCRFallbackModels() []string {
	return []string{"gemini-4-hydrogen", "gemini-3-flash-preview", "gemini-3.1-flash-lite"}
}

func NewOCRService(client *genai.Client, storage *StorageService, model string, fallbackModels ...string) *OCRService {
	service := &OCRService{client: client, storage: storage, model: model, quotaUntil: make(map[string]time.Time), now: time.Now}
	allowed := make(map[string]bool)
	for _, candidate := range FreeOCRFallbackModels() {
		allowed[candidate] = true
	}
	seen := map[string]bool{model: true}
	for _, candidate := range fallbackModels {
		if allowed[candidate] && !seen[candidate] {
			service.fallbackModels = append(service.fallbackModels, candidate)
			seen[candidate] = true
		}
	}
	return service
}

func ocrAPIError(err error) *genai.APIError {
	var apiError genai.APIError
	if errors.As(err, &apiError) {
		return &apiError
	}
	var apiErrorPointer *genai.APIError
	if errors.As(err, &apiErrorPointer) {
		return apiErrorPointer
	}
	return nil
}

func isOCRQuotaError(err error) bool {
	apiError := ocrAPIError(err)
	return apiError != nil && apiError.Code == 429
}

func ocrQuotaRetryAt(err error, now time.Time) time.Time {
	retryAt := now.Add(time.Minute)
	apiError := ocrAPIError(err)
	if apiError == nil {
		return retryAt
	}
	daily := false
	for _, detail := range apiError.Details {
		encoded, marshalErr := json.Marshal(detail)
		if marshalErr != nil {
			continue
		}
		var metadata struct {
			RetryDelay string `json:"retryDelay"`
			Violations []struct {
				QuotaID     string `json:"quotaId"`
				QuotaMetric string `json:"quotaMetric"`
			} `json:"violations"`
		}
		if json.Unmarshal(encoded, &metadata) != nil {
			continue
		}
		if delay, parseErr := time.ParseDuration(metadata.RetryDelay); parseErr == nil && delay > 0 && delay <= 24*time.Hour {
			retryAt = now.Add(delay)
		}
		for _, violation := range metadata.Violations {
			identifier := strings.ToLower(violation.QuotaID + " " + violation.QuotaMetric)
			if strings.Contains(identifier, "perday") || strings.Contains(identifier, "per_day") {
				daily = true
			}
		}
	}
	if daily {
		if location, locationErr := time.LoadLocation("America/Los_Angeles"); locationErr == nil {
			local := now.In(location)
			reset := time.Date(local.Year(), local.Month(), local.Day()+1, 0, 0, 0, 0, location)
			if reset.After(retryAt) {
				retryAt = reset
			}
		}
	}
	return retryAt
}

func (s *OCRService) modelQuotaBlocked(model string) bool {
	s.quotaMu.Lock()
	defer s.quotaMu.Unlock()
	return s.now().Before(s.quotaUntil[model])
}

func (s *OCRService) blockModelQuota(model string, err error) {
	retryAt := ocrQuotaRetryAt(err, s.now())
	s.quotaMu.Lock()
	defer s.quotaMu.Unlock()
	if retryAt.After(s.quotaUntil[model]) {
		s.quotaUntil[model] = retryAt
	}
}

const ocrPromptBase = `You are an expert at reading electricity meters (including Taiwan Taipower mechanical and digital meters). Return the current cumulative energy reading in whole kWh from the meter's MAIN register.

WHICH number to read:
- Read ONLY the main running-total register: the row of large black rotating digit wheels (odometer / cyclometer style), or the main LCD number.
- If the image is a screenshot, locate the physical meter inside it. Ignore all surrounding app readings, bill amounts, dates, buttons, and captions.
- IGNORE every other number printed on the meter: the serial number (e.g. "No. 3146159"), model or type code (e.g. "KEC-91E"), voltage / current ratings (e.g. "110/220V", "20(80)A"), frequency ("60Hz"), CLASS, manufacture year, "Rev/kWh", QR codes, and any certification text.

Determine precision BEFORE reading:
- Use the printed place-value labels, NOT wheel color, size, a grey background, or the location of the last wheel, to decide which digits are whole kWh.
- A register labeled 10^4, 10^3, 10^2, 10, 1 contains FIVE integer wheels. The wheel labeled 1 is WHOLE kWh and MUST be included, even when it is narrower or partly rotating.
- Exclude a fractional wheel ONLY when an explicit decimal point or a label such as 0.1, 1/10, or 10^-1 identifies it. Never assume the last wheel is a decimal.

Read all integer wheels left to right:
- Read the main visible glyph of each wheel, not a neighboring glyph peeking above or below it. Keep leading zeros in integerDigits.
- During a carry, examine the wheel to the right and the alignment of both glyphs. Do not blindly choose the numerically smaller glyph; a 9-to-0 transition must not lose the higher wheels.
- If a wheel is partly hidden, mid-rotation, blurred, or ambiguous, set uncertainDigits to true and confidence below 0.85. Do not raise confidence just because the result looks plausible against history.
- Use only visible evidence. Do not append zeros, drop the units wheel, or invent digits to fit the previous reading.

Confidence:
- Return confidence between 0 and 1. Lower it when there is glare, blur, an odd angle, or any digit you are unsure about.
- If no meter register is readable, return reading 0, confidence 0, integerDigits "", integerDigitCount 0, and uncertainDigits true.

Return reading, confidence, integerDigitCount, integerDigits, and uncertainDigits. integerDigitCount is the number of WHOLE places identified from the register. integerDigits contains exactly those observed digits, without spaces or a decimal point; use ? for a genuinely unreadable place. When all digits are readable, reading must equal the integer represented by integerDigits. If a place is unreadable, retain your best visible numeric observation with low confidence rather than inventing a replacement. Put concise visual evidence in notes. Return JSON only: no markdown, no explanation.`

// buildOCRPrompt returns the base instructions, plus a sanity-check hint when a
// meaningful previous reading is available (prev > 0). On first use there is no
// previous reading (prev == 0), so the hint is omitted to avoid biasing the model.
func buildOCRPrompt(prev float64) string {
	if prev <= 0 {
		return ocrPromptBase
	}
	p := strconv.FormatFloat(prev, 'f', -1, 64)
	return ocrPromptBase +
		"\n\nContext: the previous reading was " + p +
		". Use this only to detect a possible misread, not as a target or a constraint. If the visible reading is below " + p +
		" or unexpectedly far above it, re-check the full integer register and lower your confidence. Never change visible digits merely to make the reading increase."
}

func readingReviewReason(result ocrModelOutput, req *models.OCRRequest) string {
	if math.IsNaN(result.Reading) || math.IsInf(result.Reading, 0) || result.Reading < 0 {
		return "invalid"
	}
	if result.IntegerDigitCount > 0 {
		if result.IntegerDigitCount > 12 || len(result.IntegerDigits) > result.IntegerDigitCount {
			return "invalid"
		}
		if len(result.IntegerDigits) < result.IntegerDigitCount || strings.Contains(result.IntegerDigits, "?") {
			return "missingDigits"
		}
		digits, err := strconv.ParseUint(result.IntegerDigits, 10, 64)
		if err != nil || float64(digits) != result.Reading {
			return "invalid"
		}
	}
	if req.PreviousReading > 0 && result.Reading < req.PreviousReading {
		if len(strconv.FormatFloat(math.Trunc(result.Reading), 'f', 0, 64)) < len(strconv.FormatFloat(math.Trunc(req.PreviousReading), 'f', 0, 64)) {
			return "missingDigits"
		}
		return "belowPrevious"
	}
	threshold := 5000.0
	if req.PreviousUsage != nil {
		threshold = math.Max(500, *req.PreviousUsage*3)
	}
	if req.PreviousReading > 0 && result.Reading-req.PreviousReading > threshold {
		return "unusualUsage"
	}
	if result.UncertainDigits || math.IsNaN(result.Confidence) || result.Confidence < 0.85 || result.Confidence > 1 {
		return "uncertain"
	}
	return ""
}

func buildOCRReviewPrompt(req *models.OCRRequest, first ocrModelOutput) string {
	return buildOCRPrompt(req.PreviousReading) + fmt.Sprintf(
		"\n\nRe-examine the SAME image carefully. Your first reading was %g (confidence %g), which needs review. "+
			"Previous-reading context is %g; zero means there is no history. First inspect every printed place-value label and recount the WHOLE wheels, including the wheel labeled 1. "+
			"Check the main glyphs, partial carry glyphs and leading digits. A last wheel is not fractional unless an explicit decimal or fractional label proves it. "+
			"Use the image as evidence; do not append zeros, force a number above the previous reading, or invent an estimate. "+
			"If any wheel remains ambiguous, keep uncertainDigits true and confidence below 0.85, even if the numeric result seems plausible. Return the same JSON schema.",
		first.Reading, first.Confidence, req.PreviousReading)
}

// ocrResponseSchema constrains the model to the exact JSON shape we parse.
var ocrResponseSchema = &genai.Schema{
	Type: genai.TypeObject,
	Properties: map[string]*genai.Schema{
		"reading":           {Type: genai.TypeNumber},
		"confidence":        {Type: genai.TypeNumber},
		"integerDigitCount": {Type: genai.TypeInteger},
		"integerDigits":     {Type: genai.TypeString},
		"uncertainDigits":   {Type: genai.TypeBoolean},
		"notes":             {Type: genai.TypeString},
	},
	Required: []string{"reading", "confidence", "integerDigitCount", "integerDigits", "uncertainDigits"},
}

type ocrModelOutput struct {
	Reading           float64 `json:"reading"`
	Confidence        float64 `json:"confidence"`
	IntegerDigitCount int     `json:"integerDigitCount,omitempty"`
	IntegerDigits     string  `json:"integerDigits,omitempty"`
	UncertainDigits   bool    `json:"uncertainDigits,omitempty"`
	Notes             string  `json:"notes,omitempty"`
}

// Process parses an image and returns an OCRResponse.
//
// Either req.ImageBase64 or req.ImageURL must be set:
//   - ImageURL: supports gs:// paths (downloaded via the Storage service)
//   - ImageBase64: useful for the just-snapped, not-yet-uploaded case
func (s *OCRService) Process(ctx context.Context, req *models.OCRRequest) (*models.OCRResponse, error) {
	// fail-late: if the underlying client was never initialised (e.g. staging
	// has not set GEMINI_API_KEY yet) return 503.
	if s.client == nil {
		return nil, &middleware.AppError{HTTPStatus: 503, Key: "errors.ocr.not_configured"}
	}
	ctx, cancel := context.WithTimeout(ctx, ocrRequestTimeout)
	defer cancel()

	var (
		imgData []byte
		imgMIME string
	)

	switch {
	case req.ImageURL != "":
		if !strings.HasPrefix(req.ImageURL, "gs://") {
			return nil, &middleware.AppError{HTTPStatus: 400, Key: "errors.ocr.invalid_image_url"}
		}
		data, ct, err := s.storage.DownloadObject(ctx, req.ImageURL)
		if err != nil {
			return nil, &middleware.AppError{HTTPStatus: 502, Key: "errors.ocr.download_failed", Cause: err}
		}
		if ct == "application/octet-stream" {
			// If GCS did not store a ContentType, fall back to guessing from the URL extension
			if guessed, gerr := guessMimeFromURL(req.ImageURL); gerr == nil {
				ct = guessed
			}
		}
		imgData, imgMIME = data, ct
	case req.ImageBase64 != "":
		data, mime, err := decodeBase64Image(req.ImageBase64)
		if err != nil {
			return nil, &middleware.AppError{HTTPStatus: 400, Key: "errors.ocr.invalid_image", Cause: err}
		}
		imgData, imgMIME = data, mime
	default:
		return nil, &middleware.AppError{HTTPStatus: 400, Key: "errors.ocr.image_required"}
	}

	attempts := 0
	parsed, rawText, usedModel, err := s.recognize(ctx, imgData, imgMIME, buildOCRPrompt(req.PreviousReading), "", &attempts)
	if err != nil {
		return nil, err
	}
	if readingReviewReason(parsed, req) != "" {
		if reviewed, reviewedText, reviewedModel, reviewErr := s.recognize(ctx, imgData, imgMIME, buildOCRReviewPrompt(req, parsed), usedModel, &attempts); reviewErr == nil {
			if reviewed.Reading != parsed.Reading && (parsed.UncertainDigits || parsed.Confidence < 0.85) {
				reviewed.UncertainDigits = true
			}
			parsed, rawText, usedModel = reviewed, reviewedText, reviewedModel
		}
	}
	reason := readingReviewReason(parsed, req)
	if reason == "" && usedModel != s.model {
		reason = "modelFallback"
	}
	return &models.OCRResponse{
		Reading: parsed.Reading, Confidence: math.Max(0, math.Min(1, parsed.Confidence)),
		RawText: rawText, Model: usedModel, FallbackUsed: usedModel != s.model,
		RequiresReview: reason != "", ReviewReason: reason, Attempts: attempts,
	}, nil
}

func (s *OCRService) recognize(ctx context.Context, imgData []byte, imgMIME, prompt, preferredModel string, attempts *int) (ocrModelOutput, string, string, error) {
	models := append([]string{s.model}, s.fallbackModels...)
	if preferredModel != "" {
		for index, model := range models {
			if model == preferredModel {
				models = append([]string{model}, append(models[:index], models[index+1:]...)...)
				break
			}
		}
	}
	var lastQuota error
	for _, model := range models {
		if err := ctx.Err(); err != nil {
			return ocrModelOutput{}, "", "", err
		}
		if *attempts >= maxOCRModelCalls || s.modelQuotaBlocked(model) {
			continue
		}
		*attempts = *attempts + 1
		parsed, rawText, err := s.recognizeModel(ctx, imgData, imgMIME, prompt, model)
		if err == nil {
			return parsed, rawText, model, nil
		}
		if !isOCRQuotaError(err) {
			return ocrModelOutput{}, "", "", err
		}
		s.blockModelQuota(model, err)
		lastQuota = err
	}
	return ocrModelOutput{}, "", "", &middleware.AppError{HTTPStatus: 429, Key: "errors.ocr.quota_exhausted", Cause: lastQuota}
}

func (s *OCRService) recognizeModel(ctx context.Context, imgData []byte, imgMIME, prompt, model string) (ocrModelOutput, string, error) {
	contents := []*genai.Content{{
		Role: "user",
		Parts: []*genai.Part{
			{Text: prompt},
			{InlineData: &genai.Blob{MIMEType: imgMIME, Data: imgData}},
		},
	}}

	generationConfig := &genai.GenerateContentConfig{
		ResponseMIMEType: "application/json",
		ResponseSchema:   ocrResponseSchema,
		Temperature:      genai.Ptr(float32(0.0)), // Reading recognition needs to be deterministic
	}
	if model == "gemini-4-hydrogen" {
		generationConfig.ThinkingConfig = &genai.ThinkingConfig{ThinkingLevel: genai.ThinkingLevelLow}
	}
	resp, err := s.client.Models.GenerateContent(ctx, model, contents, generationConfig)
	if err != nil {
		return ocrModelOutput{}, "", &middleware.AppError{HTTPStatus: 502, Key: "errors.ocr.upstream_failed", Cause: err}
	}

	rawText := resp.Text()
	if rawText == "" {
		return ocrModelOutput{}, "", &middleware.AppError{HTTPStatus: 502, Key: "errors.ocr.no_response"}
	}

	var parsed ocrModelOutput
	if err := json.Unmarshal([]byte(rawText), &parsed); err != nil {
		return ocrModelOutput{}, "", &middleware.AppError{
			HTTPStatus: 502,
			Key:        "errors.ocr.invalid_model_output",
			Cause:      fmt.Errorf("parse %q: %w", rawText, err),
		}
	}
	if parsed.IntegerDigitCount > 0 && parsed.IntegerDigitCount <= 12 && len(parsed.IntegerDigits) == parsed.IntegerDigitCount {
		if digits, digitErr := strconv.ParseUint(parsed.IntegerDigits, 10, 64); digitErr == nil {
			parsed.Reading = float64(digits)
		}
	}

	return parsed, rawText, nil
}

// --------------- helpers ---------------

func decodeBase64Image(s string) (data []byte, mime string, err error) {
	mime = "image/jpeg"

	// data URI: data:image/png;base64,xxx
	if strings.HasPrefix(s, "data:") {
		commaIdx := strings.Index(s, ",")
		if commaIdx < 0 {
			return nil, "", fmt.Errorf("invalid data URI")
		}
		header := s[5:commaIdx]
		s = s[commaIdx+1:]
		if semi := strings.Index(header, ";"); semi > 0 {
			mime = header[:semi]
		} else {
			mime = header
		}
	}

	data, err = base64.StdEncoding.DecodeString(s)
	if err != nil {
		return nil, "", fmt.Errorf("base64 decode: %w", err)
	}
	return data, mime, nil
}

func guessMimeFromURL(url string) (string, error) {
	url = strings.ToLower(url)
	switch {
	case strings.HasSuffix(url, ".jpg"), strings.HasSuffix(url, ".jpeg"):
		return "image/jpeg", nil
	case strings.HasSuffix(url, ".png"):
		return "image/png", nil
	case strings.HasSuffix(url, ".webp"):
		return "image/webp", nil
	default:
		return "", fmt.Errorf("cannot guess MIME from URL: %s", url)
	}
}
