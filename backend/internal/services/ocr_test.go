package services

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"

	"google.golang.org/genai"
	"wattrent/internal/middleware"
	"wattrent/internal/models"
)

type ocrTestTransport func(*http.Request) (*http.Response, error)

func (transport ocrTestTransport) RoundTrip(request *http.Request) (*http.Response, error) {
	return transport(request)
}

func TestOCRQuotaErrorClassification(t *testing.T) {
	quota := genai.APIError{Code: 429, Status: "RESOURCE_EXHAUSTED", Message: "quota exhausted"}
	for _, test := range []struct {
		name string
		err  error
		want bool
	}{
		{"SDK quota value", quota, true},
		{"SDK quota pointer", &quota, true},
		{"wrapped SDK quota", &middleware.AppError{HTTPStatus: 502, Key: "errors.ocr.upstream_failed", Cause: quota}, true},
		{"invalid image", genai.APIError{Code: 400}, false},
		{"invalid credentials", genai.APIError{Code: 403}, false},
		{"temporary service failure", genai.APIError{Code: 503}, false},
		{"text is not a quota status", fmt.Errorf("upstream returned 429 in text"), false},
		{"cancelled request", context.Canceled, false},
		{"no error", nil, false},
	} {
		t.Run(test.name, func(t *testing.T) {
			if got := isOCRQuotaError(test.err); got != test.want {
				t.Fatalf("quota classification: got %v, want %v", got, test.want)
			}
		})
	}
}

func TestOCRFreeModelFallback(t *testing.T) {
	primary := "gemini-2.5-flash-lite"
	fallbacks := FreeOCRFallbackModels()
	for _, test := range []struct {
		name      string
		statuses  map[string]int
		wantModel string
		wantCalls int
		wantKey   string
	}{
		{"primary available", nil, primary, 1, ""},
		{"primary quota switches", map[string]int{primary: 429}, fallbacks[0], 2, ""},
		{"next free model has quota", map[string]int{primary: 429, fallbacks[0]: 429}, fallbacks[1], 3, ""},
		{"all free models exhausted", map[string]int{primary: 429, fallbacks[0]: 429, fallbacks[1]: 429, fallbacks[2]: 429}, "", 4, "errors.ocr.quota_exhausted"},
		{"invalid credentials never switch", map[string]int{primary: 403}, "", 1, "errors.ocr.upstream_failed"},
		{"invalid image never switches", map[string]int{primary: 400}, "", 1, "errors.ocr.upstream_failed"},
		{"temporary service error is not quota", map[string]int{primary: 503}, "", 1, "errors.ocr.upstream_failed"},
	} {
		t.Run(test.name, func(t *testing.T) {
			calls := make([]string, 0)
			client, err := genai.NewClient(context.Background(), &genai.ClientConfig{
				APIKey: "unit-test-key-not-a-secret", Backend: genai.BackendGeminiAPI,
				HTTPClient: &http.Client{Transport: ocrTestTransport(func(request *http.Request) (*http.Response, error) {
					model := strings.TrimSuffix(strings.Split(request.URL.Path, "/models/")[1], ":generateContent")
					calls = append(calls, model)
					body, readErr := io.ReadAll(request.Body)
					if readErr != nil {
						return nil, readErr
					}
					deadline, hasDeadline := request.Context().Deadline()
					if !hasDeadline || time.Until(deadline) > ocrRequestTimeout {
						t.Error("all model attempts must share the bounded OCR deadline")
					}
					var sent struct {
						GenerationConfig struct {
							ThinkingConfig *struct {
								ThinkingLevel string `json:"thinkingLevel"`
							} `json:"thinkingConfig"`
						} `json:"generationConfig"`
					}
					if json.Unmarshal(body, &sent) != nil {
						t.Fatal("model request must be valid JSON")
					}
					if model == "gemini-4-hydrogen" && (sent.GenerationConfig.ThinkingConfig == nil || sent.GenerationConfig.ThinkingConfig.ThinkingLevel != "LOW") {
						t.Error("Hydrogen must use low thinking for the interactive OCR deadline")
					}
					if model == primary && sent.GenerationConfig.ThinkingConfig != nil {
						t.Error("the primary model's thinking configuration must not change")
					}
					if !strings.Contains(string(body), "SGVsbG8=") || !strings.Contains(string(body), "39100") || !strings.Contains(string(body), "integerDigits") {
						t.Error("every model must receive the same image, history and digit rules")
					}
					status := test.statuses[model]
					if status == 0 {
						status = 200
					}
					var payload []byte
					if status >= 400 {
						payload, _ = json.Marshal(map[string]interface{}{"error": map[string]interface{}{"code": status, "status": "RESOURCE_EXHAUSTED", "message": "test response"}})
					} else {
						payload, _ = json.Marshal(map[string]interface{}{"candidates": []interface{}{map[string]interface{}{"content": map[string]interface{}{
							"role": "model", "parts": []interface{}{map[string]interface{}{"text": `{"reading":3921,"confidence":0.95,"integerDigitCount":5,"integerDigits":"39210","uncertainDigits":false}`}},
						}}}})
					}
					return &http.Response{StatusCode: status, Header: http.Header{"Content-Type": []string{"application/json"}},
						Body: io.NopCloser(strings.NewReader(string(payload))), Request: request}, nil
				})},
			})
			if err != nil {
				t.Fatal(err)
			}
			service := NewOCRService(client, nil, primary, fallbacks...)
			result, err := service.Process(context.Background(), &models.OCRRequest{ImageBase64: "SGVsbG8=", PreviousReading: 39100})
			if test.wantKey != "" {
				var appError *middleware.AppError
				if !errors.As(err, &appError) || appError.Key != test.wantKey {
					t.Fatalf("unexpected fallback error: %v", err)
				}
				if test.wantKey == "errors.ocr.quota_exhausted" && appError.HTTPStatus != 429 {
					t.Fatal("exhausted free models must return a quota status")
				}
			} else if err != nil || result.Reading != 39210 || result.Model != test.wantModel || result.Attempts != test.wantCalls || result.FallbackUsed != (test.wantModel != primary) || result.RequiresReview != (test.wantModel != primary) {
				t.Fatalf("unexpected fallback result: result=%+v err=%v", result, err)
			}
			if result != nil && result.FallbackUsed && result.ReviewReason != "modelFallback" {
				t.Fatal("high-confidence fallback observations still need explicit photo verification")
			}
			if len(calls) != test.wantCalls {
				t.Fatalf("called %d models, want %d", len(calls), test.wantCalls)
			}
			if test.statuses[primary] == 429 && test.wantKey == "" {
				before := len(calls)
				again, againErr := service.Process(context.Background(), &models.OCRRequest{ImageBase64: "SGVsbG8=", PreviousReading: 39100})
				if againErr != nil || again.Model != test.wantModel || again.Attempts != 1 || len(calls) != before+1 {
					t.Fatalf("exhausted models were not skipped: result=%+v err=%v calls=%v", again, againErr, calls)
				}
			}
			if test.wantKey == "errors.ocr.quota_exhausted" {
				before := len(calls)
				_, againErr := service.Process(context.Background(), &models.OCRRequest{ImageBase64: "SGVsbG8="})
				if !errors.As(againErr, new(*middleware.AppError)) || len(calls) != before {
					t.Fatal("cached quota exhaustion must not call models again")
				}
			}
		})
	}
}

func TestOCRFallbackReviewBudget(t *testing.T) {
	primary := "gemini-2.5-flash-lite"
	for _, retainFirst := range []bool{false, true} {
		t.Run(fmt.Sprintf("retain-first-%v", retainFirst), func(t *testing.T) {
			calls := make([]string, 0)
			perModel := make(map[string]int)
			client, err := genai.NewClient(context.Background(), &genai.ClientConfig{
				APIKey: "unit-test-key-not-a-secret", Backend: genai.BackendGeminiAPI,
				HTTPClient: &http.Client{Transport: ocrTestTransport(func(request *http.Request) (*http.Response, error) {
					model := strings.TrimSuffix(strings.Split(request.URL.Path, "/models/")[1], ":generateContent")
					calls = append(calls, model)
					perModel[model]++
					quota := !retainFirst && model == primary || retainFirst && len(calls) > 1
					status := 200
					var payload []byte
					if quota {
						status = 429
						payload = []byte(`{"error":{"code":429,"status":"RESOURCE_EXHAUSTED","message":"test quota"}}`)
					} else {
						confidence := 0.95
						if perModel[model] == 1 {
							confidence = 0.4
						}
						text, _ := json.Marshal(ocrModelOutput{Reading: 39210, Confidence: confidence, IntegerDigitCount: 5, IntegerDigits: "39210"})
						payload, _ = json.Marshal(map[string]interface{}{"candidates": []interface{}{map[string]interface{}{"content": map[string]interface{}{
							"role": "model", "parts": []interface{}{map[string]interface{}{"text": string(text)}},
						}}}})
					}
					return &http.Response{StatusCode: status, Header: http.Header{"Content-Type": []string{"application/json"}},
						Body: io.NopCloser(strings.NewReader(string(payload))), Request: request}, nil
				})},
			})
			if err != nil {
				t.Fatal(err)
			}
			service := NewOCRService(client, nil, primary, FreeOCRFallbackModels()...)
			result, err := service.Process(context.Background(), &models.OCRRequest{ImageBase64: "SGVsbG8=", PreviousReading: 39100})
			if err != nil || result.Reading != 39210 || result.RequiresReview != (retainFirst || result.FallbackUsed) || len(calls) > maxOCRModelCalls || result.Attempts != len(calls) {
				t.Fatalf("unexpected bounded review: result=%+v err=%v calls=%v", result, err, calls)
			}
			if retainFirst && (result.Model != primary || result.FallbackUsed || len(calls) != maxOCRModelCalls) {
				t.Fatal("failed recheck must preserve the first reading and original model")
			}
			if !retainFirst && (result.Model != FreeOCRFallbackModels()[0] || !result.FallbackUsed || len(calls) != 3) {
				t.Fatal("recheck must prefer the successful free model")
			}
		})
	}
}

func TestOCRFallbackWhitelist(t *testing.T) {
	approved := FreeOCRFallbackModels()[0]
	service := NewOCRService(nil, nil, "gemini-2.5-flash-lite", "gemini-3.1-pro-preview", "gemini-flash-latest", approved, approved)
	if len(service.fallbackModels) != 1 || service.fallbackModels[0] != approved {
		t.Fatal("paid models, mutable aliases and duplicates must not enter the free fallback chain")
	}
}

func TestOCRQuotaRetryTime(t *testing.T) {
	now := time.Date(2026, 12, 13, 17, 0, 0, 0, time.UTC)
	daily := genai.APIError{Code: 429, Details: []map[string]interface{}{{
		"@type": "type.googleapis.com/google.rpc.QuotaFailure", "violations": []interface{}{map[string]interface{}{
			"quotaId": "GenerateRequestsPerDayPerProjectPerModel-FreeTier",
		}},
	}}}
	if got := ocrQuotaRetryAt(daily, now); !got.Equal(time.Date(2026, 12, 14, 8, 0, 0, 0, time.UTC)) {
		t.Fatalf("daily quota retry time: %v", got)
	}
	minute := genai.APIError{Code: 429, Details: []map[string]interface{}{{"retryDelay": "12.5s"}}}
	if got := ocrQuotaRetryAt(minute, now); !got.Equal(now.Add(12500 * time.Millisecond)) {
		t.Fatalf("provider retry time: %v", got)
	}
	service := NewOCRService(nil, nil, "gemini-2.5-flash-lite")
	service.now = func() time.Time { return now }
	service.blockModelQuota(service.model, daily)
	if !service.modelQuotaBlocked(service.model) {
		t.Fatal("exhausted model must stay blocked")
	}
	now = time.Date(2026, 12, 14, 8, 0, 0, 0, time.UTC)
	if service.modelQuotaBlocked(service.model) {
		t.Fatal("model must become eligible after its quota reset")
	}
}

func TestOCRContextualImageRecheck(t *testing.T) {
	for _, test := range []struct {
		name, first, second string
		want                float64
		review              bool
	}{
		{"corrected from image", "", `{"reading":39200,"confidence":0.97}`, 39200, false},
		{"still suspicious retained", "", `{"reading":3920,"confidence":0.5}`, 3920, true},
		{"review parse failure retains first", "", `not valid JSON`, 3920, true},
		{"uncertain changed reading remains reviewable", `{"reading":39200,"confidence":0.5}`, `{"reading":39209,"confidence":0.99}`, 39209, true},
		{"uncertain consistent reading can be confirmed", `{"reading":39200,"confidence":0.5}`, `{"reading":39200,"confidence":0.99}`, 39200, false},
		{"partial wheel disagreement remains reviewable", `{"reading":39200,"confidence":0.95,"uncertainDigits":true}`, `{"reading":39209,"confidence":0.99}`, 39209, true},
	} {
		t.Run(test.name, func(t *testing.T) {
			requests := make([]string, 0)
			client, err := genai.NewClient(context.Background(), &genai.ClientConfig{
				APIKey: "unit-test-key-not-a-secret", Backend: genai.BackendGeminiAPI,
				HTTPClient: &http.Client{Transport: ocrTestTransport(func(request *http.Request) (*http.Response, error) {
					body, err := io.ReadAll(request.Body)
					if err != nil {
						return nil, err
					}
					_ = request.Body.Close()
					requests = append(requests, string(body))
					text := `{"reading":3920,"confidence":0.99}`
					if test.first != "" {
						text = test.first
					}
					if len(requests) > 1 {
						text = test.second
					}
					response, err := json.Marshal(map[string]interface{}{
						"candidates": []interface{}{map[string]interface{}{"content": map[string]interface{}{
							"role": "model", "parts": []interface{}{map[string]interface{}{"text": text}},
						}}},
					})
					if err != nil {
						return nil, err
					}
					return &http.Response{StatusCode: 200, Header: http.Header{"Content-Type": []string{"application/json"}},
						Body: io.NopCloser(strings.NewReader(string(response))), Request: request}, nil
				})},
			})
			if err != nil {
				t.Fatal(err)
			}
			result, err := NewOCRService(client, nil, "test-meter-model").Process(context.Background(), &models.OCRRequest{
				ImageBase64: "SGVsbG8=", PreviousReading: 39100,
			})
			if err != nil {
				t.Fatal(err)
			}
			if result.Reading != test.want || result.RequiresReview != test.review || result.Attempts != 2 || len(requests) != 2 {
				t.Fatalf("unexpected contextual result: reading=%g review=%v attempts=%d requests=%d", result.Reading, result.RequiresReview, result.Attempts, len(requests))
			}
			for _, request := range requests {
				if !strings.Contains(request, "SGVsbG8=") || !strings.Contains(request, "39100") {
					t.Fatal("both attempts must include the same image and history")
				}
			}
			first := ocrModelOutput{Reading: 3920}
			if test.first != "" {
				if err := json.Unmarshal([]byte(test.first), &first); err != nil {
					t.Fatal(err)
				}
			}
			if !strings.Contains(requests[1], fmt.Sprintf("%g", first.Reading)) {
				t.Fatal("review must include the initially observed result")
			}
		})
	}
}

func TestReadingReviewReason(t *testing.T) {
	usage := 100.0
	request := &models.OCRRequest{PreviousReading: 39100, PreviousUsage: &usage}
	for _, test := range []struct {
		reading, confidence float64
		want                string
	}{
		{3920, 0.99, "missingDigits"}, {39090, 0.99, "belowPrevious"},
		{39200, 0.99, ""}, {41000, 0.99, "unusualUsage"},
		{39200, 0.4, "uncertain"}, {-1, 0.9, "invalid"},
	} {
		if got := readingReviewReason(ocrModelOutput{Reading: test.reading, Confidence: test.confidence}, request); got != test.want {
			t.Errorf("reading %g: got %q, want %q", test.reading, got, test.want)
		}
	}
	prompt := buildOCRReviewPrompt(request, ocrModelOutput{Reading: 3920, Confidence: 0.9})
	if !strings.Contains(prompt, "39100") || !strings.Contains(prompt, "3920") || !strings.Contains(prompt, "do not append zeros") {
		t.Fatal("review prompt must compare history and observed reading without inventing digits")
	}
}

func TestReadingReviewReasonWithoutHistory(t *testing.T) {
	for _, test := range []struct {
		name                string
		reading, confidence float64
		want                string
	}{
		{"five integer wheels", 39210, 0.99, ""},
		{"another cumulative register", 34972, 0.99, ""},
		{"unclear register still needs review", 39210, 0.4, "uncertain"},
		{"invalid register still needs review", -1, 0.99, "invalid"},
	} {
		t.Run(test.name, func(t *testing.T) {
			got := readingReviewReason(ocrModelOutput{Reading: test.reading, Confidence: test.confidence}, &models.OCRRequest{})
			if got != test.want {
				t.Fatalf("without history: got %q, want %q", got, test.want)
			}
		})
	}
}

func TestOCRIntegerWheelEvidence(t *testing.T) {
	for _, test := range []struct {
		name   string
		result ocrModelOutput
		want   string
	}{
		{"all five whole places", ocrModelOutput{Reading: 39210, Confidence: 1, IntegerDigitCount: 5, IntegerDigits: "39210"}, ""},
		{"units omitted without history", ocrModelOutput{Reading: 3921, Confidence: 1, IntegerDigitCount: 5, IntegerDigits: "3921"}, "missingDigits"},
		{"unreadable units retained", ocrModelOutput{Reading: 3921, Confidence: 0.5, IntegerDigitCount: 5, IntegerDigits: "3921?"}, "missingDigits"},
		{"numeric result contradicts wheels", ocrModelOutput{Reading: 3921, Confidence: 1, IntegerDigitCount: 5, IntegerDigits: "39210"}, "invalid"},
		{"leading zero is a real place", ocrModelOutput{Reading: 39210, Confidence: 1, IntegerDigitCount: 6, IntegerDigits: "039210"}, ""},
		{"explicit fractional place excluded", ocrModelOutput{Reading: 3921, Confidence: 1, IntegerDigitCount: 4, IntegerDigits: "3921"}, ""},
		{"uncertain wheel overrides confidence", ocrModelOutput{Reading: 39210, Confidence: 1, IntegerDigitCount: 5, IntegerDigits: "39210", UncertainDigits: true}, "uncertain"},
	} {
		t.Run(test.name, func(t *testing.T) {
			if got := readingReviewReason(test.result, &models.OCRRequest{}); got != test.want {
				t.Fatalf("digit evidence: got %q, want %q", got, test.want)
			}
		})
	}
	for _, text := range []string{"wheel labeled 1", "FIVE integer wheels", "Ignore all surrounding app", "uncertainDigits", "9-to-0"} {
		if !strings.Contains(buildOCRPrompt(0), text) {
			t.Fatalf("prompt is missing register rule %q", text)
		}
	}
}

func TestOCRNumericReadingUsesCompleteIntegerDigits(t *testing.T) {
	for _, test := range []struct {
		name, text string
		want       float64
		review     bool
		attempts   int
	}{
		{"real distant-photo conversion", `{"reading":3921,"confidence":0.95,"integerDigitCount":5,"integerDigits":"39210","uncertainDigits":false}`, 39210, false, 1},
		{"unknown units are not invented", `{"reading":3657,"confidence":0.9,"integerDigitCount":5,"integerDigits":"3657?","uncertainDigits":true}`, 3657, true, 2},
		{"fractional wheel stays excluded", `{"reading":3921,"confidence":0.95,"integerDigitCount":4,"integerDigits":"3921","uncertainDigits":false}`, 3921, false, 1},
		{"leading zero is preserved as evidence", `{"reading":3921,"confidence":0.95,"integerDigitCount":6,"integerDigits":"039210","uncertainDigits":false}`, 39210, false, 1},
		{"wrong place count still needs review", `{"reading":3921,"confidence":0.95,"integerDigitCount":4,"integerDigits":"39210","uncertainDigits":false}`, 3921, true, 2},
		{"complete but uncertain digits still need review", `{"reading":3921,"confidence":0.95,"integerDigitCount":5,"integerDigits":"39210","uncertainDigits":true}`, 39210, true, 2},
	} {
		t.Run(test.name, func(t *testing.T) {
			calls := 0
			client, err := genai.NewClient(context.Background(), &genai.ClientConfig{
				APIKey: "unit-test-key-not-a-secret", Backend: genai.BackendGeminiAPI,
				HTTPClient: &http.Client{Transport: ocrTestTransport(func(request *http.Request) (*http.Response, error) {
					calls++
					response, marshalErr := json.Marshal(map[string]interface{}{
						"candidates": []interface{}{map[string]interface{}{"content": map[string]interface{}{
							"role": "model", "parts": []interface{}{map[string]interface{}{"text": test.text}},
						}}},
					})
					if marshalErr != nil {
						return nil, marshalErr
					}
					return &http.Response{StatusCode: 200, Header: http.Header{"Content-Type": []string{"application/json"}},
						Body: io.NopCloser(strings.NewReader(string(response))), Request: request}, nil
				})},
			})
			if err != nil {
				t.Fatal(err)
			}
			result, err := NewOCRService(client, nil, "test-meter-model").Process(context.Background(), &models.OCRRequest{ImageBase64: "SGVsbG8="})
			if err != nil {
				t.Fatal(err)
			}
			if result.Reading != test.want || result.RequiresReview != test.review || result.Attempts != test.attempts || calls != test.attempts {
				t.Fatalf("unexpected digit conversion: reading=%g review=%v attempts=%d calls=%d", result.Reading, result.RequiresReview, result.Attempts, calls)
			}
		})
	}
}

func TestDecodeBase64Image(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name     string
		input    string
		wantErr  bool
		wantMIME string
		wantData []byte
	}{
		{
			name:     "raw base64 defaults to jpeg",
			input:    "SGVsbG8=", // "Hello"
			wantMIME: "image/jpeg",
			wantData: []byte("Hello"),
		},
		{
			name:     "data uri with png",
			input:    "data:image/png;base64,SGVsbG8=",
			wantMIME: "image/png",
			wantData: []byte("Hello"),
		},
		{
			name:     "data uri without semicolon",
			input:    "data:image/webp,SGVsbG8=",
			wantMIME: "image/webp",
			wantData: []byte("Hello"),
		},
		{name: "malformed data uri", input: "data:image/png;base64", wantErr: true},
		{name: "invalid base64", input: "not!valid!base64!!!", wantErr: true},
	}

	for _, tc := range tests {
		tc := tc
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			data, mime, err := decodeBase64Image(tc.input)
			if tc.wantErr {
				if err == nil {
					t.Fatalf("expected error, got mime=%q data=%v", mime, data)
				}
				return
			}
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if mime != tc.wantMIME {
				t.Errorf("mime = %q, want %q", mime, tc.wantMIME)
			}
			if string(data) != string(tc.wantData) {
				t.Errorf("data = %q, want %q", string(data), string(tc.wantData))
			}
		})
	}
}

func TestGuessMimeFromURL(t *testing.T) {
	t.Parallel()

	tests := []struct {
		input string
		want  string
		err   bool
	}{
		{input: "gs://bucket/foo.jpg", want: "image/jpeg"},
		{input: "gs://bucket/foo.JPEG", want: "image/jpeg"},
		{input: "gs://bucket/foo.png", want: "image/png"},
		{input: "gs://bucket/foo.webp", want: "image/webp"},
		{input: "gs://bucket/foo.heic", err: true},
		{input: "gs://bucket/foo", err: true},
	}

	for _, tc := range tests {
		tc := tc
		t.Run(tc.input, func(t *testing.T) {
			t.Parallel()
			got, err := guessMimeFromURL(tc.input)
			if tc.err {
				if err == nil {
					t.Fatalf("expected error for %q, got %q", tc.input, got)
				}
				return
			}
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if got != tc.want {
				t.Errorf("got %q, want %q", got, tc.want)
			}
		})
	}
}
