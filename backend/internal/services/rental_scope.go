package services

import (
	"context"
	"regexp"
	"strings"

	"cloud.google.com/go/firestore"
	"wattrent/internal/middleware"
	"wattrent/internal/models"
)

var rentalIDPattern = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,128}$`)
var memberUIDPattern = regexp.MustCompile(`^[^/\\\x00\r\n]{1,128}$`)

func rentalError(status int, key string) error {
	return &middleware.AppError{HTTPStatus: status, Key: "errors.rental." + key}
}

func rentalAccessAllowed(role string, archived, write bool) bool {
	if role != "owner" && role != "editor" && role != "viewer" {
		return false
	}
	return !write || (!archived && role != "viewer")
}

func recordCollection(ctx context.Context, client *firestore.Client, uid, collection string) *firestore.CollectionRef {
	if scope := models.RentalFromContext(ctx); scope.ID != "" {
		return client.Collection("rentals").Doc(scope.ID).Collection(collection)
	}
	return client.Collection("users").Doc(uid).Collection(collection)
}

func authorizeRentalTransaction(ctx context.Context, transaction *firestore.Transaction, client *firestore.Client, uid string) error {
	scope := models.RentalFromContext(ctx)
	if scope.ID == "" {
		return nil
	}
	room, err := transaction.Get(client.Collection("rentals").Doc(scope.ID))
	if err != nil {
		return rentalError(403, "forbidden")
	}
	var rental models.Rental
	if err := room.DataTo(&rental); err != nil {
		return err
	}
	member, err := transaction.Get(room.Ref.Collection("members").Doc(uid))
	if err != nil {
		return rentalError(403, "forbidden")
	}
	var membership models.RentalMember
	if err := member.DataTo(&membership); err != nil {
		return err
	}
	if !rentalAccessAllowed(membership.Role, rental.ArchivedAt != nil, true) {
		return rentalError(403, "read_only")
	}
	return nil
}

func recordActor(ctx context.Context, uid string) models.Actor {
	actor := models.ActorFromContext(ctx)
	actor.UID = uid
	if actor.Name == "" {
		actor.Name = actor.Email
	}
	if actor.Name == "" {
		actor.Name = uid
	}
	return actor
}

func recordObjectPrefix(ctx context.Context, uid string) string {
	if scope := models.RentalFromContext(ctx); scope.ID != "" {
		return "rentals/" + scope.ID + "/"
	}
	return "users/" + uid + "/"
}

func validateRecordImage(ctx context.Context, uid, imageURL string) error {
	if imageURL == "" {
		return nil
	}
	_, object, err := parseGCSPath(imageURL, "")
	if err != nil || uid == "" || !strings.HasPrefix(object, recordObjectPrefix(ctx, uid)+"bills/") {
		return rentalError(403, "invalid_image_scope")
	}
	return nil
}

func attachRental(ctx context.Context, bill *models.Bill) *models.Bill {
	scope := models.RentalFromContext(ctx)
	bill.RentalID, bill.RentalName = scope.ID, scope.Name
	return bill
}

func checkBillBaseline(scope models.RentalScope, request *models.CreateBillRequest, stored float64) error {
	if scope.ID != "" && request.PreviousReading != nil && !request.MeterReplaced && *request.PreviousReading != stored {
		return &middleware.AppError{HTTPStatus: 409, Key: "errors.bill.stale_reading"}
	}
	return nil
}
