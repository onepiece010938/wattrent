package services

import (
	"testing"
	"time"

	"wattrent/internal/models"
)

func TestRentalInviteValidation(t *testing.T) {
	now := time.Date(2026, 12, 13, 0, 0, 0, 0, time.UTC)
	actor := models.Actor{UID: "member", Email: "MEMBER@example.com", EmailVerified: true}
	valid := models.RentalInvite{Email: "member@example.com", Role: "editor", ExpiresAt: now.Add(time.Hour)}
	if err := validateRentalInvite(valid, actor, now); err != nil {
		t.Fatalf("valid targeted invitation rejected: %v", err)
	}
	for _, change := range []func(*models.RentalInvite, *models.Actor){
		func(_ *models.RentalInvite, actor *models.Actor) { actor.EmailVerified = false },
		func(_ *models.RentalInvite, actor *models.Actor) { actor.Email = "other@example.com" },
		func(invite *models.RentalInvite, _ *models.Actor) { invite.Revoked = true },
		func(invite *models.RentalInvite, _ *models.Actor) { invite.ExpiresAt = now },
		func(invite *models.RentalInvite, _ *models.Actor) { invite.AcceptedBy = "different-user" },
		func(invite *models.RentalInvite, _ *models.Actor) { invite.Role = "owner" },
	} {
		invite, recipient := valid, actor
		change(&invite, &recipient)
		if err := validateRentalInvite(invite, recipient, now); err == nil {
			t.Fatal("unsafe invitation accepted")
		}
	}
	valid.AcceptedBy = actor.UID
	if err := validateRentalInvite(valid, actor, now); err != nil {
		t.Fatal("same-user retry should remain valid")
	}
}

func TestRentalNamesAndInviteHash(t *testing.T) {
	if validRentalName("  ") || validRentalName("room\nforged") || !validRentalName("信義 A 房") {
		t.Fatal("invalid rental name policy")
	}
	if inviteHash("secret-code") == "secret-code" || len(inviteHash("secret-code")) != 64 || inviteHash("first") == inviteHash("second") {
		t.Fatal("invitation code must be stored as a distinct SHA256 digest")
	}
}
