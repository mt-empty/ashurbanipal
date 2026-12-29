package ashurbanipal

import (
	"context"
	"errors"
	"fmt"
)

// timeoutDetectors are registered by each engine's file for the driver
// errors that mean the engine itself stopped a slow statement (Postgres
// 57014, MySQL 3024, MariaDB 1969, SQLite interrupt); a context deadline
// (every engine here bounds statements by one) is recognised directly.
var timeoutDetectors []func(error) bool

func registerTimeoutDetector(f func(error) bool) {
	timeoutDetectors = append(timeoutDetectors, f)
}

// isQueryTimeout reports whether err is a statement stopped by the query
// timeout (spec/protocol.md §6), to be answered 500 query_timeout.
func isQueryTimeout(err error) bool {
	if errors.Is(err, context.DeadlineExceeded) {
		return true
	}
	for _, detect := range timeoutDetectors {
		if detect(err) {
			return true
		}
	}
	return false
}

// databaseMessages are registered by each engine's file: the database's own
// message in a driver error, or false when the driver raised the error itself.
var databaseMessages []func(error) (string, bool)

func registerDatabaseMessage(f func(error) (string, bool)) {
	databaseMessages = append(databaseMessages, f)
}

func databaseMessage(err error) (string, bool) {
	for _, find := range databaseMessages {
		if message, ok := find(err); ok {
			return message, true
		}
	}
	return "", false
}

// connectionError is a failure to get a connection. Its detail can name the
// host and user, a refused login's own message included, so it is only logged
// (spec/protocol.md §2).
type connectionError struct{ err error }

func (e *connectionError) Error() string { return "database connection error: " + e.err.Error() }
func (e *connectionError) Unwrap() error { return e.err }

// QueryFailedError is the database's own message for a query it refused, where
// the request had a filter or a join (spec/protocol.md §2); 400 query_failed.
type QueryFailedError struct {
	Message string
}

func (e *QueryFailedError) Error() string { return e.Message }

// queryError is what a failed data query means. Where the request compares (it
// has a filter or a join), whatever the database reports is its answer to that
// request, unless serverTrouble: a shutdown, a lock or a lack of resources,
// which no request causes.
func queryError(err error, compares, serverTrouble bool) error {
	message, ok := databaseMessage(err)
	if !ok || !compares || serverTrouble || isQueryTimeout(err) {
		return err
	}
	return &QueryFailedError{Message: message}
}

// NotReadableError is the database's own message for a listed table it won't
// read: the role lacks the right, or the view can't run now
// (spec/protocol.md §2); 400 not_readable.
type NotReadableError struct {
	Message string
}

func (e *NotReadableError) Error() string { return e.Message }

// notReadable is err as a NotReadableError.
func notReadable(err error) error {
	message, ok := databaseMessage(err)
	if !ok {
		message = err.Error()
	}
	return &NotReadableError{Message: message}
}

// NotAllowedKind identifies which allow-list rejected a request — maps 1:1
// onto spec/protocol.md §2's unknown_source/unknown_schema/unknown_table/
// unknown_column error codes.
type NotAllowedKind int

const (
	NotAllowedSource NotAllowedKind = iota
	NotAllowedSchema
	NotAllowedTable
	NotAllowedColumn
)

// Code returns the spec/protocol.md §2 machine-readable error code for this kind.
func (k NotAllowedKind) Code() string {
	switch k {
	case NotAllowedSource:
		return "unknown_source"
	case NotAllowedSchema:
		return "unknown_schema"
	case NotAllowedTable:
		return "unknown_table"
	case NotAllowedColumn:
		return "unknown_column"
	default:
		panic(fmt.Sprintf("NotAllowedKind.Code called with unhandled kind %d", k))
	}
}

// NotAllowedError means a table/column/sort/schema/source name did not
// match the live schema allow-list (spec/protocol.md §6: no unvalidated
// identifier ever reaches SQL text). The HTTP handler maps this to 400.
type NotAllowedError struct {
	Kind NotAllowedKind
	What string
}

func (e *NotAllowedError) Error() string { return "not allowed: " + e.What }
