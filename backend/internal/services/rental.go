package services

import (
	"context"
	"strings"
	"time"
	"unicode/utf8"

	"cloud.google.com/go/firestore"
	"google.golang.org/api/iterator"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"

	"wattrent/internal/middleware"
	"wattrent/internal/models"
)

type RentalService struct {
	fs      *firestore.Client
	storage interface {
		DeleteRentalObjects(context.Context, string) error
	}
}

func NewRentalService(client *firestore.Client, storage ...interface {
	DeleteRentalObjects(context.Context, string) error
}) *RentalService {
	service := &RentalService{fs: client}
	if len(storage) > 0 {
		service.storage = storage[0]
	}
	return service
}

func validRentalName(name string) bool {
	name = strings.TrimSpace(name)
	return name != "" && utf8.RuneCountInString(name) <= 80 && !strings.ContainsAny(name, "\r\n\x00")
}

func (service *RentalService) rentalRef(id string) *firestore.DocumentRef {
	return service.fs.Collection("rentals").Doc(id)
}

func (service *RentalService) indexRef(uid, id string) *firestore.DocumentRef {
	return service.fs.Collection("users").Doc(uid).Collection("rentals").Doc(id)
}

func (service *RentalService) Authorize(ctx context.Context, uid, id string, write bool) (*models.Rental, error) {
	if !memberUIDPattern.MatchString(uid) || !rentalIDPattern.MatchString(id) {
		return nil, rentalError(403, "forbidden")
	}
	member, err := service.rentalRef(id).Collection("members").Doc(uid).Get(ctx)
	if err != nil {
		if status.Code(err) == codes.NotFound {
			return nil, rentalError(403, "forbidden")
		}
		return nil, err
	}
	var membership models.RentalMember
	if err := member.DataTo(&membership); err != nil {
		return nil, err
	}
	snapshot, err := service.rentalRef(id).Get(ctx)
	if err != nil {
		if status.Code(err) == codes.NotFound {
			return nil, rentalError(403, "forbidden")
		}
		return nil, err
	}
	var rental models.Rental
	if err := snapshot.DataTo(&rental); err != nil {
		return nil, err
	}
	if !rentalAccessAllowed(membership.Role, rental.ArchivedAt != nil, write) {
		return nil, rentalError(403, "read_only")
	}
	rental.ID, rental.Role = id, membership.Role
	return &rental, nil
}

func (service *RentalService) List(ctx context.Context, uid string) ([]*models.Rental, error) {
	result := make([]*models.Rental, 0)
	indexes := service.fs.Collection("users").Doc(uid).Collection("rentals").Documents(ctx)
	defer indexes.Stop()
	for {
		index, err := indexes.Next()
		if err == iterator.Done {
			break
		}
		if err != nil {
			return nil, err
		}
		rental, err := service.Authorize(ctx, uid, index.Ref.ID, false)
		if err != nil {
			if appError, ok := err.(*middleware.AppError); ok && appError.HTTPStatus == 403 {
				continue
			}
			return nil, err
		}
		result = append(result, rental)
	}
	return result, nil
}

func (service *RentalService) Create(ctx context.Context, actor models.Actor, name string) (*models.Rental, error) {
	if actor.UID == "" {
		return nil, rentalError(401, "forbidden")
	}
	if !validRentalName(name) {
		return nil, rentalError(400, "invalid_name")
	}
	ref := service.fs.Collection("rentals").NewDoc()
	now := time.Now().UTC()
	rental := &models.Rental{ID: ref.ID, Name: strings.TrimSpace(name), OwnerUID: actor.UID, Role: "owner", MemberCount: 1, CreatedAt: now}
	err := service.fs.RunTransaction(ctx, func(ctx context.Context, transaction *firestore.Transaction) error {
		if err := transaction.Set(ref, map[string]interface{}{
			"name": rental.Name, "ownerUid": actor.UID, "memberCount": 1,
			"createdAt": firestore.ServerTimestamp, "updatedAt": firestore.ServerTimestamp,
		}); err != nil {
			return err
		}
		if err := transaction.Set(ref.Collection("members").Doc(actor.UID), map[string]interface{}{
			"uid": actor.UID, "name": actor.Name, "email": actor.Email, "role": "owner", "joinedAt": firestore.ServerTimestamp,
		}); err != nil {
			return err
		}
		return transaction.Set(service.indexRef(actor.UID, ref.ID), map[string]interface{}{
			"rentalId": ref.ID, "joinedAt": firestore.ServerTimestamp,
		})
	})
	return rental, err
}

func (service *RentalService) Members(ctx context.Context, uid, id string) ([]models.RentalMember, error) {
	if _, err := service.Authorize(ctx, uid, id, false); err != nil {
		return nil, err
	}
	result := make([]models.RentalMember, 0)
	documents := service.rentalRef(id).Collection("members").OrderBy("joinedAt", firestore.Asc).Documents(ctx)
	defer documents.Stop()
	for {
		document, err := documents.Next()
		if err == iterator.Done {
			break
		}
		if err != nil {
			return nil, err
		}
		var member models.RentalMember
		if err := document.DataTo(&member); err != nil {
			return nil, err
		}
		result = append(result, member)
	}
	return result, nil
}

func (service *RentalService) Update(ctx context.Context, uid, id string, request *models.UpdateRentalRequest) (*models.Rental, error) {
	if !rentalIDPattern.MatchString(id) {
		return nil, rentalError(403, "forbidden")
	}
	if request.Name != nil && !validRentalName(*request.Name) {
		return nil, rentalError(400, "invalid_name")
	}
	err := service.fs.RunTransaction(ctx, func(ctx context.Context, transaction *firestore.Transaction) error {
		snapshot, err := transaction.Get(service.rentalRef(id))
		if err != nil {
			return rentalError(403, "forbidden")
		}
		var rental models.Rental
		if err := snapshot.DataTo(&rental); err != nil {
			return err
		}
		if rental.OwnerUID != uid {
			return rentalError(403, "owner_required")
		}
		if rental.Deleting {
			return rentalError(409, "deleting")
		}
		updates := []firestore.Update{{Path: "updatedAt", Value: firestore.ServerTimestamp}}
		if request.Name != nil {
			updates = append(updates, firestore.Update{Path: "name", Value: strings.TrimSpace(*request.Name)})
		}
		if request.Archived != nil {
			var archived interface{}
			if *request.Archived {
				archived = firestore.ServerTimestamp
			}
			updates = append(updates, firestore.Update{Path: "archivedAt", Value: archived})
		}
		return transaction.Update(snapshot.Ref, updates)
	})
	if err != nil {
		return nil, err
	}
	return service.Authorize(ctx, uid, id, false)
}

func (service *RentalService) RemoveMember(ctx context.Context, uid, id, memberID string) error {
	if !rentalIDPattern.MatchString(id) || !memberUIDPattern.MatchString(memberID) {
		return rentalError(403, "forbidden")
	}
	return service.fs.RunTransaction(ctx, func(ctx context.Context, transaction *firestore.Transaction) error {
		snapshot, err := transaction.Get(service.rentalRef(id))
		if err != nil {
			return rentalError(403, "forbidden")
		}
		var rental models.Rental
		if err := snapshot.DataTo(&rental); err != nil {
			return err
		}
		if uid != rental.OwnerUID && uid != memberID {
			return rentalError(403, "owner_required")
		}
		if memberID == rental.OwnerUID {
			return rentalError(409, "transfer_required")
		}
		memberRef := snapshot.Ref.Collection("members").Doc(memberID)
		if _, err := transaction.Get(memberRef); err != nil {
			if status.Code(err) == codes.NotFound {
				return nil
			}
			return err
		}
		if err := transaction.Delete(memberRef); err != nil {
			return err
		}
		if err := transaction.Delete(service.indexRef(memberID, id)); err != nil {
			return err
		}
		return transaction.Update(snapshot.Ref, []firestore.Update{
			{Path: "memberCount", Value: firestore.Increment(-1)}, {Path: "updatedAt", Value: firestore.ServerTimestamp},
		})
	})
}

func (service *RentalService) Transfer(ctx context.Context, uid, id, targetUID string) error {
	if !rentalIDPattern.MatchString(id) || !memberUIDPattern.MatchString(targetUID) || uid == targetUID {
		return rentalError(400, "invalid_member")
	}
	return service.fs.RunTransaction(ctx, func(ctx context.Context, transaction *firestore.Transaction) error {
		snapshot, err := transaction.Get(service.rentalRef(id))
		if err != nil {
			return rentalError(403, "forbidden")
		}
		var rental models.Rental
		if err := snapshot.DataTo(&rental); err != nil {
			return err
		}
		if rental.OwnerUID != uid {
			return rentalError(403, "owner_required")
		}
		if rental.Deleting {
			return rentalError(409, "deleting")
		}
		member := snapshot.Ref.Collection("members").Doc(targetUID)
		if _, err := transaction.Get(member); err != nil {
			return rentalError(400, "invalid_member")
		}
		if err := transaction.Update(member, []firestore.Update{{Path: "role", Value: "owner"}}); err != nil {
			return err
		}
		if err := transaction.Update(snapshot.Ref.Collection("members").Doc(uid), []firestore.Update{{Path: "role", Value: "editor"}}); err != nil {
			return err
		}
		return transaction.Update(snapshot.Ref, []firestore.Update{{Path: "ownerUid", Value: targetUID}, {Path: "updatedAt", Value: firestore.ServerTimestamp}})
	})
}

func (service *RentalService) Delete(ctx context.Context, uid, id string) error {
	if !rentalIDPattern.MatchString(id) {
		return rentalError(403, "forbidden")
	}
	ref := service.rentalRef(id)
	err := service.fs.RunTransaction(ctx, func(ctx context.Context, transaction *firestore.Transaction) error {
		snapshot, err := transaction.Get(ref)
		if err != nil {
			return rentalError(403, "forbidden")
		}
		var rental models.Rental
		if err := snapshot.DataTo(&rental); err != nil {
			return err
		}
		if rental.OwnerUID != uid {
			return rentalError(403, "owner_required")
		}
		if rental.MemberCount > 1 {
			return rentalError(409, "remove_members_first")
		}
		return transaction.Update(ref, []firestore.Update{
			{Path: "deleting", Value: true}, {Path: "archivedAt", Value: firestore.ServerTimestamp},
		})
	})
	if err != nil {
		return err
	}
	if service.storage != nil {
		if err := service.storage.DeleteRentalObjects(ctx, id); err != nil {
			return err
		}
	}
	invites := service.fs.Collection("rentalInvites").Where("rentalId", "==", id).Documents(ctx)
	defer invites.Stop()
	for {
		document, err := invites.Next()
		if err == iterator.Done {
			break
		}
		if err != nil {
			return err
		}
		if _, err := document.Ref.Delete(ctx); err != nil {
			return err
		}
	}
	collections := ref.Collections(ctx)
	for {
		collection, err := collections.Next()
		if err == iterator.Done {
			break
		}
		if err != nil {
			return err
		}
		if collection.ID == "members" {
			continue
		}
		documents := collection.DocumentRefs(ctx)
		for {
			document, err := documents.Next()
			if err == iterator.Done {
				break
			}
			if err != nil {
				return err
			}
			if err := (&AccountService{fs: service.fs}).deleteDocTree(ctx, document); err != nil {
				return err
			}
		}
	}
	batch := service.fs.Batch()
	batch.Delete(ref.Collection("members").Doc(uid))
	batch.Delete(ref)
	batch.Delete(service.indexRef(uid, id))
	_, err = batch.Commit(ctx)
	return err
}
