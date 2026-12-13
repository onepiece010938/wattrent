// Package services wraps Firestore / Storage / Gemini OCR operations and
// handles the model <-> Firestore document mapping plus business rules.
package services

import (
	"context"
	"time"

	"cloud.google.com/go/firestore"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"

	"wattrent/internal/middleware"
	"wattrent/internal/models"
)

// SettingsService operates on /users/{uid}/settings/current.
type SettingsService struct {
	fs *firestore.Client
}

func NewSettingsService(fs *firestore.Client) *SettingsService {
	return &SettingsService{fs: fs}
}

const settingsDocID = "current"

func (s *SettingsService) settingsRef(ctx context.Context, uid string) *firestore.DocumentRef {
	return recordCollection(ctx, s.fs, uid, "settings").Doc(settingsDocID)
}

// Get fetches the user's settings; returns the defaults if none exist (without writing them).
func (s *SettingsService) Get(ctx context.Context, uid string) (*models.UserSettings, error) {
	snap, err := s.settingsRef(ctx, uid).Get(ctx)
	if err != nil {
		if status.Code(err) == codes.NotFound {
			d := models.DefaultUserSettings()
			d.UpdatedAt = time.Now().UTC()
			return &d, nil
		}
		return nil, err
	}

	var settings models.UserSettings
	if err := snap.DataTo(&settings); err != nil {
		return nil, err
	}
	return &settings, nil
}

// Save fully overwrites the settings.
func (s *SettingsService) Save(ctx context.Context, uid string, settings *models.UserSettings) error {
	if uid == "" {
		return middleware.ErrUnauthorized
	}
	settings.UpdatedAt = time.Now().UTC()
	return s.fs.RunTransaction(ctx, func(ctx context.Context, tx *firestore.Transaction) error {
		if err := authorizeRentalTransaction(ctx, tx, s.fs, uid); err != nil {
			return err
		}
		if err := tx.Set(s.settingsRef(ctx, uid), settings); err != nil {
			return err
		}
		return tx.Update(s.settingsRef(ctx, uid), []firestore.Update{{Path: "updatedAt", Value: firestore.ServerTimestamp}})
	})
}

// Patch performs a partial update; nil fields are left untouched.
func (s *SettingsService) Patch(ctx context.Context, uid string, req *models.UpdateSettingsRequest) (*models.UserSettings, error) {
	updates := make([]firestore.Update, 0, 8)
	if req.DefaultElectricityRate != nil {
		updates = append(updates, firestore.Update{Path: "defaultElectricityRate", Value: *req.DefaultElectricityRate})
	}
	if req.DefaultRent != nil {
		updates = append(updates, firestore.Update{Path: "defaultRent", Value: *req.DefaultRent})
	}
	if req.PreviousMeterReading != nil {
		updates = append(updates, firestore.Update{Path: "previousMeterReading", Value: *req.PreviousMeterReading})
	}
	if req.LandlordName != nil {
		updates = append(updates, firestore.Update{Path: "landlordName", Value: *req.LandlordName})
	}
	if req.PaymentMethod != nil {
		updates = append(updates, firestore.Update{Path: "paymentMethod", Value: *req.PaymentMethod})
	}
	if req.MessageTemplate != nil {
		updates = append(updates, firestore.Update{Path: "messageTemplate", Value: *req.MessageTemplate})
	}
	if req.SetupCompleted != nil {
		updates = append(updates, firestore.Update{Path: "setupCompleted", Value: *req.SetupCompleted})
	}
	if req.Language != nil {
		updates = append(updates, firestore.Update{Path: "language", Value: *req.Language})
	}
	if req.NotificationsEnabled != nil {
		updates = append(updates, firestore.Update{Path: "notificationsEnabled", Value: *req.NotificationsEnabled})
	}
	if req.AutoBackup != nil {
		updates = append(updates, firestore.Update{Path: "autoBackup", Value: *req.AutoBackup})
	}

	if len(updates) == 0 {
		return s.Get(ctx, uid)
	}

	updates = append(updates, firestore.Update{Path: "updatedAt", Value: firestore.ServerTimestamp})

	ref := s.settingsRef(ctx, uid)
	updateError := s.fs.RunTransaction(ctx, func(ctx context.Context, tx *firestore.Transaction) error {
		if err := authorizeRentalTransaction(ctx, tx, s.fs, uid); err != nil {
			return err
		}
		if _, err := tx.Get(ref); err != nil {
			return err
		}
		return tx.Update(ref, updates)
	})
	if err := updateError; err != nil {
		// Auto-create the settings document if it does not yet exist
		if status.Code(err) == codes.NotFound {
			defaults := models.DefaultUserSettings()
			s.applyPatchToStruct(&defaults, req)
			if err := s.Save(ctx, uid, &defaults); err != nil {
				return nil, err
			}
			return &defaults, nil
		}
		return nil, err
	}
	return s.Get(ctx, uid)
}

func (s *SettingsService) applyPatchToStruct(dst *models.UserSettings, req *models.UpdateSettingsRequest) {
	if req.DefaultElectricityRate != nil {
		dst.DefaultElectricityRate = *req.DefaultElectricityRate
	}
	if req.DefaultRent != nil {
		dst.DefaultRent = *req.DefaultRent
	}
	if req.PreviousMeterReading != nil {
		dst.PreviousMeterReading = *req.PreviousMeterReading
	}
	if req.LandlordName != nil {
		dst.LandlordName = *req.LandlordName
	}
	if req.PaymentMethod != nil {
		dst.PaymentMethod = *req.PaymentMethod
	}
	if req.MessageTemplate != nil {
		dst.MessageTemplate = *req.MessageTemplate
	}
	if req.SetupCompleted != nil {
		dst.SetupCompleted = *req.SetupCompleted
	}
	if req.Language != nil {
		dst.Language = *req.Language
	}
	if req.NotificationsEnabled != nil {
		dst.NotificationsEnabled = *req.NotificationsEnabled
	}
	if req.AutoBackup != nil {
		dst.AutoBackup = *req.AutoBackup
	}
}

// SetPreviousMeterReading syncs the "previous reading" inside settings after a
// bill is created. Usually wrapped in a transaction with the bill creation.
func (s *SettingsService) SetPreviousMeterReading(ctx context.Context, uid string, reading float64) error {
	return s.fs.RunTransaction(ctx, func(ctx context.Context, tx *firestore.Transaction) error {
		if err := authorizeRentalTransaction(ctx, tx, s.fs, uid); err != nil {
			return err
		}
		return tx.Set(s.settingsRef(ctx, uid), map[string]interface{}{
			"previousMeterReading": reading, "updatedAt": firestore.ServerTimestamp,
		}, firestore.MergeAll)
	})
}

// Delete removes the settings (resetting them to defaults).
func (s *SettingsService) Delete(ctx context.Context, uid string) error {
	err := s.fs.RunTransaction(ctx, func(ctx context.Context, tx *firestore.Transaction) error {
		if err := authorizeRentalTransaction(ctx, tx, s.fs, uid); err != nil {
			return err
		}
		return tx.Delete(s.settingsRef(ctx, uid))
	})
	if err != nil && status.Code(err) != codes.NotFound {
		return err
	}
	return nil
}
