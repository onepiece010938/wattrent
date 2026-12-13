package services

import (
	"context"
	"testing"

	"wattrent/internal/models"
)

func TestRentalAccessAllowed(t *testing.T) {
	for _, test := range []struct {
		role                  string
		archived, write, want bool
	}{
		{"owner", false, true, true}, {"editor", false, true, true},
		{"viewer", false, false, true}, {"viewer", false, true, false},
		{"owner", true, false, true}, {"owner", true, true, false},
		{"", false, false, false}, {"admin", false, true, false},
	} {
		if got := rentalAccessAllowed(test.role, test.archived, test.write); got != test.want {
			t.Errorf("role %q archived=%v write=%v got %v", test.role, test.archived, test.write, got)
		}
	}
}

func TestRecordActorUsesVerifiedUID(t *testing.T) {
	ctx := models.WithActor(context.Background(), models.Actor{UID: "forged", Name: "Roommate", Email: "member@example.com"})
	if actor := recordActor(ctx, "verified-user"); actor.UID != "verified-user" || actor.Name != "Roommate" {
		t.Fatal("payment actor must use the authenticated UID")
	}
}

func TestRecordImageScopeAndSharedBaseline(t *testing.T) {
	personal := context.Background()
	room := models.WithRentalScope(personal, models.RentalScope{ID: "room-one", Role: "editor"})
	if validateRecordImage(personal, "alice", "gs://bucket/users/bob/bills/photo.jpg") == nil ||
		validateRecordImage(room, "alice", "gs://bucket/rentals/room-two/bills/photo.jpg") == nil {
		t.Fatal("cross-user or cross-room photo accepted")
	}
	if err := validateRecordImage(room, "alice", "gs://bucket/rentals/room-one/bills/photo.jpg"); err != nil {
		t.Fatalf("same room image rejected: %v", err)
	}
	previous := 39100.0
	request := &models.CreateBillRequest{PreviousReading: &previous}
	if checkBillBaseline(models.RentalScope{ID: "shared"}, request, 39200) == nil {
		t.Fatal("stale shared baseline accepted")
	}
	request.MeterReplaced = true
	if checkBillBaseline(models.RentalScope{ID: "shared"}, request, 39200) != nil {
		t.Fatal("explicit replacement rejected")
	}
}
