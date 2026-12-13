package models

import (
	"context"
	"time"
)

type Actor struct {
	UID           string `json:"uid" firestore:"uid"`
	Name          string `json:"name" firestore:"name"`
	Email         string `json:"email,omitempty" firestore:"email"`
	EmailVerified bool   `json:"-" firestore:"-"`
}

type Rental struct {
	ID          string     `json:"id" firestore:"-"`
	Name        string     `json:"name" firestore:"name"`
	OwnerUID    string     `json:"ownerUid" firestore:"ownerUid"`
	Role        string     `json:"role" firestore:"-"`
	MemberCount int        `json:"memberCount" firestore:"memberCount"`
	Deleting    bool       `json:"deleting,omitempty" firestore:"deleting,omitempty"`
	ArchivedAt  *time.Time `json:"archivedAt,omitempty" firestore:"archivedAt,omitempty"`
	CreatedAt   time.Time  `json:"createdAt" firestore:"createdAt"`
}

type RentalMember struct {
	UID      string    `json:"uid" firestore:"uid"`
	Name     string    `json:"name" firestore:"name"`
	Email    string    `json:"email" firestore:"email"`
	Role     string    `json:"role" firestore:"role"`
	JoinedAt time.Time `json:"joinedAt" firestore:"joinedAt"`
}

type RentalInvite struct {
	ID         string    `json:"id" firestore:"-"`
	RentalID   string    `json:"rentalId" firestore:"rentalId"`
	RentalName string    `json:"rentalName" firestore:"rentalName"`
	Email      string    `json:"email" firestore:"email"`
	Role       string    `json:"role" firestore:"role"`
	CreatedBy  string    `json:"createdBy" firestore:"createdBy"`
	CreatedAt  time.Time `json:"createdAt" firestore:"createdAt"`
	ExpiresAt  time.Time `json:"expiresAt" firestore:"expiresAt"`
	AcceptedBy string    `json:"acceptedBy,omitempty" firestore:"acceptedBy,omitempty"`
	Revoked    bool      `json:"revoked" firestore:"revoked"`
}

type CreateRentalRequest struct {
	Name string `json:"name" binding:"required,max=80"`
}

type UpdateRentalRequest struct {
	Name     *string `json:"name" binding:"omitempty,max=80"`
	Archived *bool   `json:"archived"`
}

type CreateRentalInviteRequest struct {
	Email string `json:"email" binding:"required,email,max=254"`
	Role  string `json:"role" binding:"required,oneof=editor viewer"`
}

type AcceptRentalInviteRequest struct {
	Code string `json:"code" binding:"required,min=32,max=64"`
}

type RentalScope struct {
	ID       string
	Name     string
	Role     string
	Archived bool
}

type requestContextKey int

const (
	actorContextKey requestContextKey = iota
	rentalContextKey
)

func WithActor(ctx context.Context, actor Actor) context.Context {
	return context.WithValue(ctx, actorContextKey, actor)
}

func ActorFromContext(ctx context.Context) Actor {
	actor, _ := ctx.Value(actorContextKey).(Actor)
	return actor
}

func WithRentalScope(ctx context.Context, scope RentalScope) context.Context {
	return context.WithValue(ctx, rentalContextKey, scope)
}

func RentalFromContext(ctx context.Context) RentalScope {
	scope, _ := ctx.Value(rentalContextKey).(RentalScope)
	return scope
}
