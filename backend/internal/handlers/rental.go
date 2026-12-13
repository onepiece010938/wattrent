package handlers

import (
	"context"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"golang.org/x/sync/errgroup"

	"wattrent/internal/middleware"
	"wattrent/internal/models"
)

type rentalAuthorizer interface {
	Authorize(context.Context, string, string, bool) (*models.Rental, error)
}

type rentalStore interface {
	rentalAuthorizer
	List(context.Context, string) ([]*models.Rental, error)
	Create(context.Context, models.Actor, string) (*models.Rental, error)
	Update(context.Context, string, string, *models.UpdateRentalRequest) (*models.Rental, error)
	Delete(context.Context, string, string) error
	Members(context.Context, string, string) ([]models.RentalMember, error)
	RemoveMember(context.Context, string, string, string) error
	SetMemberRole(context.Context, string, string, string, string) error
	Transfer(context.Context, string, string, string) error
	CreateInvite(context.Context, models.Actor, string, *models.CreateRentalInviteRequest) (*models.RentalInvite, string, error)
	Invites(context.Context, string, string) ([]models.RentalInvite, error)
	RevokeInvite(context.Context, string, string, string) error
	AcceptInvite(context.Context, models.Actor, string) (*models.Rental, error)
}

type reportBillStore interface {
	List(context.Context, string, int) ([]*models.Bill, error)
	ListYear(context.Context, string, int) ([]*models.Bill, error)
}

type RentalHandler struct {
	rentals rentalStore
	bills   reportBillStore
}

func NewRentalHandler(rentals rentalStore, bills reportBillStore) *RentalHandler {
	return &RentalHandler{rentals: rentals, bills: bills}
}

func rentalHTTPError(status int, key string) error {
	return &middleware.AppError{HTTPStatus: status, Key: "errors.rental." + key}
}

func RentalScope(store rentalAuthorizer) gin.HandlerFunc {
	return func(request *gin.Context) {
		id := strings.TrimSpace(request.Query("rentalId"))
		if id == "" || id == "personal" {
			request.Request = request.Request.WithContext(models.WithRentalScope(request.Request.Context(), models.RentalScope{}))
			request.Next()
			return
		}
		if id == "all" {
			_ = request.Error(rentalHTTPError(400, "select_one"))
			request.Abort()
			return
		}
		write := request.Request.Method != http.MethodGet && request.Request.Method != http.MethodHead
		rental, err := store.Authorize(request.Request.Context(), middleware.GetUID(request), id, write)
		if err != nil {
			_ = request.Error(err)
			request.Abort()
			return
		}
		request.Request = request.Request.WithContext(models.WithRentalScope(request.Request.Context(), models.RentalScope{
			ID: rental.ID, Name: rental.Name, Role: rental.Role, Archived: rental.ArchivedAt != nil,
		}))
		request.Next()
	}
}

func rentalReply(request *gin.Context, data interface{}, err error) {
	if err != nil {
		_ = request.Error(err)
		return
	}
	request.JSON(http.StatusOK, models.ApiResponse{Success: true, Data: data})
}

func bindRental(request *gin.Context, payload interface{}) bool {
	if err := request.ShouldBindJSON(payload); err != nil {
		_ = request.Error(&middleware.AppError{HTTPStatus: 400, Key: "errors.bad_request", Cause: err})
		return false
	}
	return true
}

func (handler *RentalHandler) List(request *gin.Context) {
	data, err := handler.rentals.List(request.Request.Context(), middleware.GetUID(request))
	rentalReply(request, data, err)
}

func (handler *RentalHandler) Get(request *gin.Context) {
	data, err := handler.rentals.Authorize(request.Request.Context(), middleware.GetUID(request), request.Param("id"), false)
	rentalReply(request, data, err)
}

func (handler *RentalHandler) Create(request *gin.Context) {
	var payload models.CreateRentalRequest
	if !bindRental(request, &payload) {
		return
	}
	data, err := handler.rentals.Create(request.Request.Context(), models.ActorFromContext(request.Request.Context()), payload.Name)
	rentalReply(request, data, err)
}

func (handler *RentalHandler) Update(request *gin.Context) {
	var payload models.UpdateRentalRequest
	if !bindRental(request, &payload) {
		return
	}
	data, err := handler.rentals.Update(request.Request.Context(), middleware.GetUID(request), request.Param("id"), &payload)
	rentalReply(request, data, err)
}

func (handler *RentalHandler) Delete(request *gin.Context) {
	err := handler.rentals.Delete(request.Request.Context(), middleware.GetUID(request), request.Param("id"))
	rentalReply(request, nil, err)
}

func (handler *RentalHandler) Members(request *gin.Context) {
	data, err := handler.rentals.Members(request.Request.Context(), middleware.GetUID(request), request.Param("id"))
	rentalReply(request, data, err)
}

func (handler *RentalHandler) RemoveMember(request *gin.Context) {
	err := handler.rentals.RemoveMember(request.Request.Context(), middleware.GetUID(request), request.Param("id"), request.Param("uid"))
	rentalReply(request, nil, err)
}

func (handler *RentalHandler) SetMemberRole(request *gin.Context) {
	var payload struct {
		Role string `json:"role" binding:"required,oneof=editor viewer"`
	}
	if !bindRental(request, &payload) {
		return
	}
	err := handler.rentals.SetMemberRole(request.Request.Context(), middleware.GetUID(request), request.Param("id"), request.Param("uid"), payload.Role)
	rentalReply(request, nil, err)
}

func (handler *RentalHandler) Transfer(request *gin.Context) {
	var payload struct {
		UID string `json:"uid" binding:"required,max=128"`
	}
	if !bindRental(request, &payload) {
		return
	}
	err := handler.rentals.Transfer(request.Request.Context(), middleware.GetUID(request), request.Param("id"), payload.UID)
	rentalReply(request, nil, err)
}

func (handler *RentalHandler) Invites(request *gin.Context) {
	data, err := handler.rentals.Invites(request.Request.Context(), middleware.GetUID(request), request.Param("id"))
	rentalReply(request, data, err)
}

func (handler *RentalHandler) CreateInvite(request *gin.Context) {
	var payload models.CreateRentalInviteRequest
	if !bindRental(request, &payload) {
		return
	}
	invite, code, err := handler.rentals.CreateInvite(request.Request.Context(), models.ActorFromContext(request.Request.Context()), request.Param("id"), &payload)
	rentalReply(request, gin.H{"invite": invite, "code": code}, err)
}

func (handler *RentalHandler) RevokeInvite(request *gin.Context) {
	err := handler.rentals.RevokeInvite(request.Request.Context(), middleware.GetUID(request), request.Param("id"), request.Param("invite"))
	rentalReply(request, nil, err)
}

func (handler *RentalHandler) AcceptInvite(request *gin.Context) {
	var payload models.AcceptRentalInviteRequest
	if !bindRental(request, &payload) {
		return
	}
	data, err := handler.rentals.AcceptInvite(request.Request.Context(), models.ActorFromContext(request.Request.Context()), payload.Code)
	rentalReply(request, data, err)
}

func (handler *RentalHandler) reportScopes(request *gin.Context) ([]models.RentalScope, error) {
	id := request.Query("rentalId")
	if id == "" || id == "personal" {
		return []models.RentalScope{{}}, nil
	}
	uid := middleware.GetUID(request)
	if id != "all" {
		rental, err := handler.rentals.Authorize(request.Request.Context(), uid, id, false)
		if err != nil {
			return nil, err
		}
		return []models.RentalScope{{ID: rental.ID, Name: rental.Name, Role: rental.Role, Archived: rental.ArchivedAt != nil}}, nil
	}
	rentals, err := handler.rentals.List(request.Request.Context(), uid)
	if err != nil {
		return nil, err
	}
	if len(rentals) > 100 {
		return nil, rentalHTTPError(413, "report_limit")
	}
	scopes := []models.RentalScope{{}}
	for _, rental := range rentals {
		scopes = append(scopes, models.RentalScope{ID: rental.ID, Name: rental.Name, Role: rental.Role, Archived: rental.ArchivedAt != nil})
	}
	return scopes, nil
}

func (handler *RentalHandler) collectBills(request *gin.Context, scopes []models.RentalScope, year *int) ([]*models.Bill, error) {
	group, context := errgroup.WithContext(request.Request.Context())
	group.SetLimit(5)
	parts := make([][]*models.Bill, len(scopes))
	uid := middleware.GetUID(request)
	for index, scope := range scopes {
		group.Go(func() error {
			requestContext := models.WithRentalScope(context, scope)
			var err error
			if year == nil {
				parts[index], err = handler.bills.List(requestContext, uid, 100)
			} else {
				parts[index], err = handler.bills.ListYear(requestContext, uid, *year)
			}
			return err
		})
	}
	if err := group.Wait(); err != nil {
		return nil, err
	}
	result := make([]*models.Bill, 0)
	for _, part := range parts {
		result = append(result, part...)
	}
	if len(result) > 5000 {
		return nil, rentalHTTPError(413, "report_limit")
	}
	sort.SliceStable(result, func(left, right int) bool { return result[left].CreatedAt.After(result[right].CreatedAt) })
	return result, nil
}

func (handler *RentalHandler) RecentBills(request *gin.Context) {
	scopes, err := handler.reportScopes(request)
	if err != nil {
		rentalReply(request, nil, err)
		return
	}
	bills, err := handler.collectBills(request, scopes, nil)
	if len(bills) > 200 {
		bills = bills[:200]
	}
	rentalReply(request, bills, err)
}

func (handler *RentalHandler) Expenses(request *gin.Context) {
	year := time.Now().Year()
	if value := request.Query("year"); value != "" {
		parsed, err := strconv.Atoi(value)
		if err != nil || parsed < 1900 || parsed > 2100 {
			rentalReply(request, nil, rentalHTTPError(400, "invalid_year"))
			return
		}
		year = parsed
	}
	scopes, err := handler.reportScopes(request)
	if err != nil {
		rentalReply(request, nil, err)
		return
	}
	bills, err := handler.collectBills(request, scopes, &year)
	rentalReply(request, gin.H{"year": year, "bills": bills, "scopeCount": len(scopes)}, err)
}
