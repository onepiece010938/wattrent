package services

import (
	"context"
	"fmt"
	"time"

	"cloud.google.com/go/firestore"
	"google.golang.org/api/iterator"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"

	"wattrent/internal/middleware"
	"wattrent/internal/models"
)

// BillService operates on /users/{uid}/bills/{billId}.
type BillService struct {
	fs       *firestore.Client
	settings *SettingsService
}

func NewBillService(fs *firestore.Client, settings *SettingsService) *BillService {
	return &BillService{fs: fs, settings: settings}
}

func (s *BillService) billsCol(ctx context.Context, uid string) *firestore.CollectionRef {
	return recordCollection(ctx, s.fs, uid, "bills")
}

// Create creates a new bill.
//
// Inside one transaction:
//  1. Write the new bill.
//  2. Update settings.previousMeterReading to this reading.
//
// Note: previousReading is taken from the current settings; if this is the
// first bill, previousReading=0.
func (s *BillService) Create(ctx context.Context, uid string, req *models.CreateBillRequest) (*models.Bill, error) {
	if err := validateRecordImage(ctx, uid, req.ImageURL); err != nil {
		return nil, err
	}
	periodStart, err := parsePeriod(req.Period)
	if err != nil {
		return nil, &middleware.AppError{
			HTTPStatus: 400,
			Key:        "errors.bill.invalid_period",
			Cause:      err,
		}
	}

	settingsRef := recordCollection(ctx, s.fs, uid, "settings").Doc(settingsDocID)
	billRef := s.billsCol(ctx, uid).NewDoc()

	var created models.Bill

	err = s.fs.RunTransaction(ctx, func(ctx context.Context, tx *firestore.Transaction) error {
		if err := authorizeRentalTransaction(ctx, tx, s.fs, uid); err != nil {
			return err
		}
		// 1. Determine the previous meter reading. Prefer the value the client
		//    sent (the user can view/edit it on the capture screen); fall back to
		//    settings.previousMeterReading (default 0 if missing).
		var prevReading float64
		if snap, err := tx.Get(settingsRef); err == nil {
			if v, err := snap.DataAt("previousMeterReading"); err == nil {
				if f, ok := v.(float64); ok {
					prevReading = f
				}
			}
		} else if status.Code(err) != codes.NotFound {
			return err
		}
		if req.PreviousReading != nil {
			if err := checkBillBaseline(models.RentalFromContext(ctx), req, prevReading); err != nil {
				return err
			}
			prevReading = *req.PreviousReading
		}

		if req.MeterReading < prevReading {
			return &middleware.AppError{
				HTTPStatus: 400,
				Key:        "errors.bill.reading_decreased",
			}
		}

		usage := req.MeterReading - prevReading
		electricityCost := usage * req.ElectricityRate
		now := time.Now().UTC()

		bill := models.Bill{
			Period:           req.Period,
			PeriodStart:      periodStart,
			MeterReading:     req.MeterReading,
			PreviousReading:  prevReading,
			ElectricityUsage: usage,
			ElectricityRate:  req.ElectricityRate,
			ElectricityCost:  electricityCost,
			Rent:             req.Rent,
			TotalAmount:      electricityCost + req.Rent,
			ImageURL:         req.ImageURL,
			CreatedAt:        now,
			UpdatedAt:        now,
		}
		actor := recordActor(ctx, uid)
		bill.CreatedBy = &actor

		if err := tx.Set(billRef, bill); err != nil {
			return err
		}

		// 2. Update settings.previousMeterReading
		if err := tx.Set(settingsRef, map[string]interface{}{
			"previousMeterReading": req.MeterReading,
			"updatedAt":            firestore.ServerTimestamp,
		}, firestore.MergeAll); err != nil {
			return err
		}

		bill.ID = billRef.ID
		created = bill
		return nil
	})
	if err != nil {
		return nil, err
	}

	return attachRental(ctx, &created), nil
}

// Get fetches a single bill.
func (s *BillService) Get(ctx context.Context, uid, billID string) (*models.Bill, error) {
	snap, err := s.billsCol(ctx, uid).Doc(billID).Get(ctx)
	if err != nil {
		if status.Code(err) == codes.NotFound {
			return nil, &middleware.AppError{
				HTTPStatus: 404,
				Key:        "errors.bill.not_found",
			}
		}
		return nil, err
	}
	bill, err := docToBill(snap)
	if err != nil {
		return nil, err
	}
	return attachRental(ctx, bill), nil
}

// List lists every bill for a user (newest first).
func (s *BillService) List(ctx context.Context, uid string, limit int) ([]*models.Bill, error) {
	if limit <= 0 || limit > 100 {
		limit = 50
	}

	q := s.billsCol(ctx, uid).OrderBy("createdAt", firestore.Desc).Limit(limit)
	iter := q.Documents(ctx)
	defer iter.Stop()

	bills := make([]*models.Bill, 0, limit)
	for {
		snap, err := iter.Next()
		if err == iterator.Done {
			break
		}
		if err != nil {
			return nil, err
		}
		b, err := docToBill(snap)
		if err != nil {
			return nil, err
		}
		bills = append(bills, attachRental(ctx, b))
	}
	return bills, nil
}

// Latest returns the most recent bill.
func (s *BillService) Latest(ctx context.Context, uid string) (*models.Bill, error) {
	bills, err := s.List(ctx, uid, 1)
	if err != nil {
		return nil, err
	}
	if len(bills) == 0 {
		return nil, nil
	}
	return bills[0], nil
}

func (s *BillService) ListYear(ctx context.Context, uid string, year int) ([]*models.Bill, error) {
	if year < 1900 || year > 2100 {
		return nil, rentalError(400, "invalid_year")
	}
	documents := s.billsCol(ctx, uid).Where("period", ">=", fmt.Sprintf("%04d-01", year)).
		Where("period", "<", fmt.Sprintf("%04d-01", year+1)).OrderBy("period", firestore.Asc).Limit(3001).Documents(ctx)
	defer documents.Stop()
	result := make([]*models.Bill, 0)
	for {
		document, err := documents.Next()
		if err == iterator.Done {
			break
		}
		if err != nil {
			return nil, err
		}
		bill, err := docToBill(document)
		if err != nil {
			return nil, err
		}
		result = append(result, attachRental(ctx, bill))
		if len(result) > 3000 {
			return nil, rentalError(413, "report_limit")
		}
	}
	return result, nil
}

// SetPaid toggles the payment status. paid=true -> paidAt=now; paid=false -> paidAt=nil.
func (s *BillService) SetPaid(ctx context.Context, uid, billID string, paid bool) (*models.Bill, error) {
	err := s.fs.RunTransaction(ctx, func(ctx context.Context, tx *firestore.Transaction) error {
		if err := authorizeRentalTransaction(ctx, tx, s.fs, uid); err != nil {
			return err
		}
		ref := s.billsCol(ctx, uid).Doc(billID)
		snapshot, err := tx.Get(ref)
		if err != nil {
			return err
		}
		bill, err := docToBill(snapshot)
		if err != nil {
			return err
		}
		if (bill.PaidAt != nil) == paid {
			return nil
		}
		updates := []firestore.Update{{Path: "updatedAt", Value: firestore.ServerTimestamp}}
		if paid {
			updates = append(updates, firestore.Update{Path: "paidAt", Value: firestore.ServerTimestamp},
				firestore.Update{Path: "paidBy", Value: recordActor(ctx, uid)})
		} else {
			updates = append(updates, firestore.Update{Path: "paidAt", Value: nil}, firestore.Update{Path: "paidBy", Value: nil})
		}
		return tx.Update(ref, updates)
	})
	if err != nil {
		if status.Code(err) == codes.NotFound {
			return nil, &middleware.AppError{HTTPStatus: 404, Key: "errors.bill.not_found"}
		}
		return nil, err
	}
	return s.Get(ctx, uid, billID)
}

// Delete deletes a bill; paid bills cannot be deleted.
func (s *BillService) Delete(ctx context.Context, uid, billID string) error {
	return s.fs.RunTransaction(ctx, func(ctx context.Context, tx *firestore.Transaction) error {
		if err := authorizeRentalTransaction(ctx, tx, s.fs, uid); err != nil {
			return err
		}
		ref := s.billsCol(ctx, uid).Doc(billID)
		snapshot, err := tx.Get(ref)
		if err != nil {
			return err
		}
		bill, err := docToBill(snapshot)
		if err != nil {
			return err
		}
		if bill.PaidAt != nil {
			return &middleware.AppError{HTTPStatus: 409, Key: "errors.bill.cannot_delete_paid"}
		}
		return tx.Delete(ref)
	})
}

// ----------------------- helpers -----------------------

// parsePeriod converts "YYYY-MM" to time.Time (first day of the month at 00:00 Asia/Taipei).
func parsePeriod(period string) (time.Time, error) {
	loc, _ := time.LoadLocation("Asia/Taipei")
	t, err := time.ParseInLocation("2006-01", period, loc)
	if err != nil {
		return time.Time{}, fmt.Errorf("invalid period %q (expected YYYY-MM): %w", period, err)
	}
	return t, nil
}

func docToBill(snap *firestore.DocumentSnapshot) (*models.Bill, error) {
	var bill models.Bill
	if err := snap.DataTo(&bill); err != nil {
		return nil, err
	}
	bill.ID = snap.Ref.ID
	return &bill, nil
}
