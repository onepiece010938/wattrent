package services

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"net/mail"
	"strings"
	"time"

	"cloud.google.com/go/firestore"
	"google.golang.org/api/iterator"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"

	"wattrent/internal/models"
)

func inviteHash(code string) string {
	digest := sha256.Sum256([]byte(code))
	return hex.EncodeToString(digest[:])
}

func validateRentalInvite(invite models.RentalInvite, actor models.Actor, now time.Time) error {
	if !actor.EmailVerified {
		return rentalError(403, "verify_email")
	}
	if invite.Revoked || !now.Before(invite.ExpiresAt) || (invite.Role != "editor" && invite.Role != "viewer") ||
		(invite.AcceptedBy != "" && invite.AcceptedBy != actor.UID) {
		return rentalError(410, "invalid_invite")
	}
	if !strings.EqualFold(strings.TrimSpace(actor.Email), invite.Email) {
		return rentalError(403, "wrong_email")
	}
	return nil
}

func (service *RentalService) CreateInvite(ctx context.Context, actor models.Actor, id string, request *models.CreateRentalInviteRequest) (*models.RentalInvite, string, error) {
	email := strings.ToLower(strings.TrimSpace(request.Email))
	parsed, err := mail.ParseAddress(email)
	if err != nil || parsed.Address != email || (request.Role != "editor" && request.Role != "viewer") {
		return nil, "", rentalError(400, "invalid_invite")
	}
	if !rentalIDPattern.MatchString(id) {
		return nil, "", rentalError(403, "forbidden")
	}
	bytes := make([]byte, 32)
	if _, err := rand.Read(bytes); err != nil {
		return nil, "", err
	}
	code := base64.RawURLEncoding.EncodeToString(bytes)
	ref := service.fs.Collection("rentalInvites").Doc(inviteHash(code))
	now := time.Now().UTC()
	invite := &models.RentalInvite{ID: ref.ID, RentalID: id, Email: email, Role: request.Role,
		CreatedBy: actor.UID, CreatedAt: now, ExpiresAt: now.Add(7 * 24 * time.Hour)}
	err = service.fs.RunTransaction(ctx, func(ctx context.Context, transaction *firestore.Transaction) error {
		snapshot, err := transaction.Get(service.rentalRef(id))
		if err != nil {
			return rentalError(403, "forbidden")
		}
		var rental models.Rental
		if err := snapshot.DataTo(&rental); err != nil {
			return err
		}
		if rental.OwnerUID != actor.UID {
			return rentalError(403, "owner_required")
		}
		if rental.ArchivedAt != nil {
			return rentalError(409, "read_only")
		}
		if rental.MemberCount >= 20 {
			return rentalError(409, "member_limit")
		}
		if strings.EqualFold(actor.Email, email) {
			return rentalError(409, "already_member")
		}
		invite.RentalName = rental.Name
		return transaction.Set(ref, map[string]interface{}{
			"rentalId": id, "rentalName": rental.Name, "email": email, "role": request.Role,
			"createdBy": actor.UID, "createdAt": firestore.ServerTimestamp, "expiresAt": invite.ExpiresAt,
			"revoked": false,
		})
	})
	return invite, code, err
}

func (service *RentalService) Invites(ctx context.Context, uid, id string) ([]models.RentalInvite, error) {
	rental, err := service.Authorize(ctx, uid, id, false)
	if err != nil {
		return nil, err
	}
	if rental.Role != "owner" {
		return nil, rentalError(403, "owner_required")
	}
	result := make([]models.RentalInvite, 0)
	documents := service.fs.Collection("rentalInvites").Where("rentalId", "==", id).Documents(ctx)
	defer documents.Stop()
	for {
		document, err := documents.Next()
		if err == iterator.Done {
			break
		}
		if err != nil {
			return nil, err
		}
		var invite models.RentalInvite
		if err := document.DataTo(&invite); err != nil {
			return nil, err
		}
		invite.ID = document.Ref.ID
		result = append(result, invite)
	}
	return result, nil
}

func (service *RentalService) RevokeInvite(ctx context.Context, uid, id, inviteID string) error {
	if !rentalIDPattern.MatchString(id) || !rentalIDPattern.MatchString(inviteID) {
		return rentalError(403, "forbidden")
	}
	return service.fs.RunTransaction(ctx, func(ctx context.Context, transaction *firestore.Transaction) error {
		room, err := transaction.Get(service.rentalRef(id))
		if err != nil {
			return rentalError(403, "forbidden")
		}
		var rental models.Rental
		if err := room.DataTo(&rental); err != nil {
			return err
		}
		if rental.OwnerUID != uid {
			return rentalError(403, "owner_required")
		}
		ref := service.fs.Collection("rentalInvites").Doc(inviteID)
		snapshot, err := transaction.Get(ref)
		if err != nil {
			return rentalError(404, "invalid_invite")
		}
		var invite models.RentalInvite
		if err := snapshot.DataTo(&invite); err != nil {
			return err
		}
		if invite.RentalID != id {
			return rentalError(403, "forbidden")
		}
		return transaction.Update(ref, []firestore.Update{{Path: "revoked", Value: true}})
	})
}

func (service *RentalService) AcceptInvite(ctx context.Context, actor models.Actor, code string) (*models.Rental, error) {
	code = strings.TrimSpace(code)
	decoded, err := base64.RawURLEncoding.DecodeString(code)
	if err != nil || len(decoded) != 32 || actor.UID == "" {
		return nil, rentalError(400, "invalid_invite")
	}
	ref := service.fs.Collection("rentalInvites").Doc(inviteHash(code))
	var rentalID string
	err = service.fs.RunTransaction(ctx, func(ctx context.Context, transaction *firestore.Transaction) error {
		snapshot, err := transaction.Get(ref)
		if err != nil {
			return rentalError(410, "invalid_invite")
		}
		var invite models.RentalInvite
		if err := snapshot.DataTo(&invite); err != nil {
			return err
		}
		if err := validateRentalInvite(invite, actor, time.Now().UTC()); err != nil {
			return err
		}
		room, err := transaction.Get(service.rentalRef(invite.RentalID))
		if err != nil {
			return rentalError(410, "invalid_invite")
		}
		var rental models.Rental
		if err := room.DataTo(&rental); err != nil {
			return err
		}
		if rental.OwnerUID != invite.CreatedBy || rental.ArchivedAt != nil {
			return rentalError(410, "invalid_invite")
		}
		memberRef := room.Ref.Collection("members").Doc(actor.UID)
		_, memberErr := transaction.Get(memberRef)
		if memberErr != nil && status.Code(memberErr) != codes.NotFound {
			return memberErr
		}
		if memberErr != nil {
			if rental.MemberCount >= 20 {
				return rentalError(409, "member_limit")
			}
			if err := transaction.Set(memberRef, map[string]interface{}{
				"uid": actor.UID, "name": actor.Name, "email": actor.Email, "role": invite.Role,
				"joinedAt": firestore.ServerTimestamp,
			}); err != nil {
				return err
			}
			if err := transaction.Update(room.Ref, []firestore.Update{{Path: "memberCount", Value: firestore.Increment(1)}}); err != nil {
				return err
			}
		}
		if err := transaction.Set(service.indexRef(actor.UID, invite.RentalID), map[string]interface{}{
			"rentalId": invite.RentalID, "joinedAt": firestore.ServerTimestamp,
		}); err != nil {
			return err
		}
		if err := transaction.Update(ref, []firestore.Update{{Path: "acceptedBy", Value: actor.UID}, {Path: "acceptedAt", Value: firestore.ServerTimestamp}}); err != nil {
			return err
		}
		rentalID = invite.RentalID
		return nil
	})
	if err != nil {
		return nil, err
	}
	return service.Authorize(ctx, actor.UID, rentalID, false)
}

func (service *RentalService) SetMemberRole(ctx context.Context, uid, id, memberID, role string) error {
	if !rentalIDPattern.MatchString(id) || !memberUIDPattern.MatchString(memberID) || (role != "editor" && role != "viewer") {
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
		if memberID == uid {
			return rentalError(409, "transfer_required")
		}
		member := snapshot.Ref.Collection("members").Doc(memberID)
		if _, err := transaction.Get(member); err != nil {
			return rentalError(404, "invalid_member")
		}
		return transaction.Update(member, []firestore.Update{{Path: "role", Value: role}})
	})
}
