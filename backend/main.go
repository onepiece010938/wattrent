// Cloud Run entry point.
//
// Startup order:
//  1. config.Load reads environment variables
//  2. clients.New builds Firestore / Storage / Gemini (AI Studio or Vertex) / Firebase Auth
//  3. services receive their clients
//  4. handlers receive their services
//  5. router + middleware
//  6. graceful shutdown: on SIGINT / SIGTERM, wait for in-flight requests before exiting
package main

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/getsentry/sentry-go"
	sentrygin "github.com/getsentry/sentry-go/gin"
	"github.com/gin-gonic/gin"

	"wattrent/internal/clients"
	"wattrent/internal/config"
	"wattrent/internal/handlers"
	"wattrent/internal/middleware"
	"wattrent/internal/services"
)

// version is injected by build flag: -ldflags "-X main.version=$SHA"
var version = "dev"

func main() {
	slog.SetDefault(slog.New(slog.NewJSONHandler(os.Stdout, nil)))
	slog.Info("wattrent api starting", "version", version)

	cfg, err := config.Load()
	if err != nil {
		slog.Error("config load failed", "err", err)
		os.Exit(1)
	}

	// Sentry must be initialised before anything else so that subsequent
	// errors and panics can be captured. When SENTRY_DSN is empty Sentry is
	// disabled and all sentry.* calls become no-ops, so we can call them
	// unconditionally elsewhere.
	if cfg.SentryDSN != "" {
		if err := sentry.Init(sentry.ClientOptions{
			Dsn:              cfg.SentryDSN,
			Environment:      cfg.Env,
			Release:          "wattrent-api@" + version,
			TracesSampleRate: 0.0, // tracing disabled for now; enable later when we want spans
			SendDefaultPII:   false,
			AttachStacktrace: true,
		}); err != nil {
			slog.Warn("sentry init failed; continuing without it", "err", err)
		} else {
			slog.Info("sentry initialised", "env", cfg.Env, "release", version)
			defer sentry.Flush(2 * time.Second)
		}
	} else {
		slog.Info("sentry disabled (SENTRY_DSN not set)")
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	cls, err := clients.New(ctx, cfg)
	if err != nil {
		slog.Error("clients init failed", "err", err)
		os.Exit(1)
	}
	defer func() {
		if err := cls.Close(); err != nil {
			slog.Error("clients close failed", "err", err)
		}
	}()

	settingsSvc := services.NewSettingsService(cls.Firestore)
	billSvc := services.NewBillService(cls.Firestore, settingsSvc)
	storageSvc := services.NewStorageService(cls.Storage, cfg.MetersBucket)
	var fallbackModels []string
	if cfg.AIBackend == "gemini" {
		fallbackModels = services.FreeOCRFallbackModels()
	}
	ocrSvc := services.NewOCRService(cls.Gemini, storageSvc, cfg.GeminiModel, fallbackModels...)
	userSvc := services.NewUserService(cls.Firestore)
	// deleteAuthUser is disabled under AUTH_BYPASS where the uid is a synthetic
	// dev user that exists in no Firebase project.
	accountSvc := services.NewAccountService(cls.Firestore, storageSvc, cls.Auth, !cfg.AuthBypass)
	lineSvc := services.NewLINEAuthService(cls.Auth, cfg.LINEChannelID, cfg.LINEChannelSecret)

	router := buildRouter(cfg, cls, settingsSvc, billSvc, storageSvc, ocrSvc, userSvc, accountSvc, lineSvc)

	server := &http.Server{
		Addr:              ":" + cfg.Port,
		Handler:           router,
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       30 * time.Second,
		WriteTimeout:      60 * time.Second,
		IdleTimeout:       120 * time.Second,
	}

	go func() {
		slog.Info("listening", "port", cfg.Port)
		if err := server.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			slog.Error("server error", "err", err)
			stop()
		}
	}()

	<-ctx.Done()
	slog.Info("shutdown signal received")

	shutdownCtx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if err := server.Shutdown(shutdownCtx); err != nil {
		slog.Error("graceful shutdown failed", "err", err)
	}
	slog.Info("server stopped")
}

func buildRouter(
	cfg *config.Config,
	cls *clients.Clients,
	settingsSvc *services.SettingsService,
	billSvc *services.BillService,
	storageSvc *services.StorageService,
	ocrSvc *services.OCRService,
	userSvc *services.UserService,
	accountSvc *services.AccountService,
	lineSvc *services.LINEAuthService,
) *gin.Engine {
	if cfg.Env == "production" {
		gin.SetMode(gin.ReleaseMode)
	}

	r := gin.New()
	// RequestID runs first so every subsequent middleware / log line carries it.
	r.Use(middleware.RequestID())
	r.Use(gin.Recovery())
	// sentrygin is registered AFTER Recovery so that its deferred recover()
	// runs first on the way back up the middleware stack: it captures the
	// panic, re-panics, then gin.Recovery() returns the 500 to the client.
	if cfg.SentryDSN != "" {
		r.Use(sentrygin.New(sentrygin.Options{Repanic: true, WaitForDelivery: false}))
	}
	r.Use(middleware.CORS(cfg))
	r.Use(middleware.RequestLogger())
	r.Use(middleware.ErrorHandler())

	// Cloud Run health check (no auth required)
	r.GET("/health", func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{"status": "ok", "version": version})
	})

	// Handlers
	billHandler := handlers.NewBillHandler(billSvc, storageSvc)
	settingsHandler := handlers.NewSettingsHandler(settingsSvc)
	ocrHandler := handlers.NewOCRHandler(ocrSvc)
	uploadHandler := handlers.NewUploadHandler(storageSvc)
	userHandler := handlers.NewUserHandler(userSvc)
	accountHandler := handlers.NewAccountHandler(accountSvc)
	lineAuthHandler := handlers.NewLINEAuthHandler(lineSvc)
	rentalSvc := services.NewRentalService(cls.Firestore, storageSvc)
	rentalHandler := handlers.NewRentalHandler(rentalSvc, billSvc)

	api := r.Group("/api/v1")
	api.GET("/health", func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{"status": "ok", "version": version})
	})

	// Per-uid token-bucket rate limit. Generous enough to never hit during normal
	// use, but stops a single account from accidentally (or maliciously) DDoSing
	// us. Numbers tuned around: 1 capture / 5s = 0.2 rps; allow 30 req/min burst.
	apiLimiter := middleware.NewRateLimit(0.5 /* tokens/sec ≈ 30/min */, 30 /* burst */, 10*time.Minute)
	// Stricter limit for the expensive OCR endpoint (Gemini calls cost money).
	ocrLimiter := middleware.NewRateLimit(0.05 /* 3/min */, 10 /* burst */, 10*time.Minute)
	// Per-IP limit for unauthenticated SSO exchange endpoints (LINE, future
	// providers). Sign-in is a one-shot human action so a tiny budget is fine.
	authLimiter := middleware.NewRateLimit(0.1 /* 6/min */, 10 /* burst */, 10*time.Minute)

	// Unauthenticated SSO token-exchange routes. These cannot live under the
	// `authed` group because that's where Bearer-token verification runs —
	// these endpoints exist precisely to mint that Bearer token.
	api.POST("/auth/line/exchange", authLimiter.Middleware(), lineAuthHandler.Exchange)

	// Everything below requires auth
	authed := api.Group("")
	authed.Use(middleware.Auth(cls.Auth, cfg))
	authed.Use(apiLimiter.Middleware())
	{
		// Users
		authed.GET("/users/me", userHandler.GetMe)
		authed.POST("/users/me", userHandler.UpsertMe)
		authed.DELETE("/users/me", accountHandler.DeleteMe)
		authed.DELETE("/users/me/data", accountHandler.ClearData)
		authed.GET("/rentals", rentalHandler.List)
		authed.POST("/rentals", rentalHandler.Create)
		authed.POST("/rentals/accept", rentalHandler.AcceptInvite)
		authed.GET("/rentals/bills", rentalHandler.RecentBills)
		authed.GET("/rentals/:id", rentalHandler.Get)
		authed.PATCH("/rentals/:id", rentalHandler.Update)
		authed.DELETE("/rentals/:id", rentalHandler.Delete)
		authed.GET("/rentals/:id/members", rentalHandler.Members)
		authed.PATCH("/rentals/:id/members/:uid", rentalHandler.SetMemberRole)
		authed.DELETE("/rentals/:id/members/:uid", rentalHandler.RemoveMember)
		authed.POST("/rentals/:id/ownership", rentalHandler.Transfer)
		authed.GET("/rentals/:id/invites", rentalHandler.Invites)
		authed.POST("/rentals/:id/invites", rentalHandler.CreateInvite)
		authed.DELETE("/rentals/:id/invites/:invite", rentalHandler.RevokeInvite)
		authed.GET("/reports/expenses", rentalHandler.Expenses)
		records := authed.Group("")
		records.Use(handlers.RentalScope(rentalSvc))

		// OCR (extra rate limit on top of the global one)
		records.POST("/ocr/process", ocrLimiter.Middleware(), ocrHandler.Process)

		// Uploads
		records.POST("/uploads/sign", uploadHandler.Sign)

		// Bills
		bills := records.Group("/bills")
		bills.POST("", billHandler.Create)
		bills.GET("", billHandler.List)
		bills.GET("/latest", billHandler.Latest)
		bills.GET("/:id", billHandler.Get)
		bills.PUT("/:id/payment", billHandler.UpdatePayment)
		bills.DELETE("/:id", billHandler.Delete)

		// Settings (no longer takes :userId; uid comes from the token)
		settings := records.Group("/settings")
		settings.GET("", settingsHandler.Get)
		settings.PUT("", settingsHandler.Save)
		settings.PATCH("", settingsHandler.Patch)
		settings.DELETE("", settingsHandler.Delete)
	}

	return r
}
