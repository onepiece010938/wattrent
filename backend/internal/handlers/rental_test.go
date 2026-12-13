package handlers

import (
	"context"
	"net/http"
	"testing"

	"github.com/gin-gonic/gin"
	"wattrent/internal/config"
	"wattrent/internal/middleware"
	"wattrent/internal/models"
)

type fakeRentalAuthorizer struct {
	role, lastUID string
	calls         int
}

func (store *fakeRentalAuthorizer) Authorize(_ context.Context, uid, id string, write bool) (*models.Rental, error) {
	store.calls++
	store.lastUID = uid
	if id != "allowed-room" || (store.role == "viewer" && write) {
		return nil, &middleware.AppError{HTTPStatus: 403, Key: "errors.rental.forbidden"}
	}
	return &models.Rental{ID: id, Name: "Shared room", Role: store.role}, nil
}

func TestRentalScopeAuthorization(t *testing.T) {
	for _, test := range []struct {
		name, method, query, role string
		want                      int
	}{
		{"personal remains isolated", "GET", "?userId=forged", "editor", 200},
		{"member can write", "POST", "?rentalId=allowed-room&userId=forged", "editor", 200},
		{"viewer reads", "GET", "?rentalId=allowed-room", "viewer", 200},
		{"viewer cannot write", "POST", "?rentalId=allowed-room", "viewer", 403},
		{"other room denied", "GET", "?rentalId=other-room", "editor", 403},
		{"all is not a write scope", "POST", "?rentalId=all", "editor", 400},
	} {
		t.Run(test.name, func(t *testing.T) {
			gin.SetMode(gin.TestMode)
			router := gin.New()
			router.Use(middleware.ErrorHandler(), middleware.Auth(nil, &config.Config{AuthBypass: true, AuthBypassUID: "test-uid"}))
			store := &fakeRentalAuthorizer{role: test.role}
			router.Use(RentalScope(store))
			router.Handle(test.method, "/scope", func(request *gin.Context) {
				request.JSON(200, models.ApiResponse{Success: true, Data: models.RentalFromContext(request.Request.Context())})
			})
			environment := &testEnv{router: router}
			response := environment.do(t, test.method, "/scope"+test.query, map[string]string{"userId": "forged"})
			if response.Code != test.want {
				t.Fatalf("got %d: %s", response.Code, response.Body.String())
			}
			if store.calls > 0 && store.lastUID != "test-uid" {
				t.Fatal("client userId was trusted")
			}
			if response.Code == http.StatusOK && test.query == "?userId=forged" && store.calls != 0 {
				t.Fatal("personal scope must not impersonate a room")
			}
		})
	}
}
