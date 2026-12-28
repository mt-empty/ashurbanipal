package ashurbanipal

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"regexp"
	"strconv"
	"strings"
)

// MaxConditions caps conditions per request, counted inside groups too (spec/protocol.md §5.4.2).
const MaxConditions = 10

// MaxGroupDepth is how deep a group may sit, the top-level array being depth 0.
const MaxGroupDepth = 3

// MaxInItems caps an IN list (spec/protocol.md §5.4.2).
const MaxInItems = 1000

// Path limits (spec/protocol.md §5.4.2).
const (
	MaxPathSteps    = 8
	MaxPathKeyBytes = 255
	MaxPathIndex    = math.MaxInt32
)

// Wire operators must come from this allow-list before reaching SQL (spec/protocol.md §5.4.2).
var validOps = map[string]bool{
	"=": true, "!=": true, ">": true, "<": true, ">=": true, "<=": true,
	"LIKE": true, "ILIKE": true, "IN": true, "BETWEEN": true, "IS NULL": true, "IS NOT NULL": true,
}

func opTakesValue(op string) bool {
	return op != "IS NULL" && op != "IS NOT NULL"
}

// opIsPattern: LIKE and ILIKE take a pattern, which is always bound as text.
func opIsPattern(op string) bool {
	return op == "LIKE" || op == "ILIKE"
}

// LiteralKind is how the user typed a filter value.
type LiteralKind int

const (
	LiteralText LiteralKind = iota
	LiteralBool
	LiteralNumber
)

// FilterLiteral is one filter value (spec/protocol.md §5.4.2). Text is the
// quoted text, true or false, or a number's digits as typed.
type FilterLiteral struct {
	Kind LiteralKind
	Text string
}

// numberRe is the numbers spec/filter-dsl.md §2 reads without quotes.
var numberRe = regexp.MustCompile(`^[+-]?([0-9]+\.?[0-9]*|\.[0-9]+)([eE][+-]?[0-9]+)?$`)

func (l *FilterLiteral) UnmarshalJSON(b []byte) error {
	var v any
	if err := json.Unmarshal(b, &v); err != nil {
		return err
	}
	switch v := v.(type) {
	case string:
		*l = FilterLiteral{Text: v}
		return nil
	case bool:
		*l = FilterLiteral{Kind: LiteralBool, Text: strconv.FormatBool(v)}
		return nil
	case map[string]any:
		if number, ok := v["number"].(string); ok && numberRe.MatchString(number) {
			*l = FilterLiteral{Kind: LiteralNumber, Text: number}
			return nil
		}
	}
	return errors.New(`a value must be a string, true, false or a number such as {"number": "60"}`)
}

// FilterValue is a condition's value: one for most ops, a list for IN and
// BETWEEN.
type FilterValue struct {
	Items []FilterLiteral
	List  bool
}

// StringValue is a value of one quoted text.
func StringValue(v string) *FilterValue { return &FilterValue{Items: []FilterLiteral{{Text: v}}} }

func (v *FilterValue) UnmarshalJSON(b []byte) error {
	if b[0] == '[' {
		*v = FilterValue{List: true}
		return json.Unmarshal(b, &v.Items)
	}
	*v = FilterValue{Items: make([]FilterLiteral, 1)}
	return json.Unmarshal(b, &v.Items[0])
}

// checkValueShape checks a value against its op (spec/protocol.md §5.4.2).
func checkValueShape(at string, op string, v *FilterValue) error {
	switch {
	case !opTakesValue(op) && v != nil:
		return filterErr("condition %s: op %q takes no value", at, op)
	case !opTakesValue(op):
		return nil
	case v == nil:
		return filterErr("condition %s: op %q requires a value", at, op)
	case op == "IN":
		if !v.List || len(v.Items) < 1 || len(v.Items) > MaxInItems {
			return filterErr("condition %s: op \"IN\" needs an array of 1 to %d values", at, MaxInItems)
		}
	case op == "BETWEEN":
		if !v.List || len(v.Items) != 2 {
			return filterErr("condition %s: op \"BETWEEN\" needs an array of two values, [low, high]", at)
		}
	case v.List:
		return filterErr("condition %s: op %q needs one value", at, op)
	case opIsPattern(op) && v.Items[0].Kind != LiteralText:
		return filterErr("condition %s: op %q needs a string value", at, op)
	}
	return nil
}

// Condition holds untrusted filter input: planJoin and tableWhereClause check Column
// against the live catalog before it reaches SQL (spec/protocol.md §5.4.2).
type Condition struct {
	Logic  *string      `json:"logic,omitempty"`
	Not    bool         `json:"not,omitempty"`
	Column string       `json:"column"`
	Op     string       `json:"op"`
	Value  *FilterValue `json:"value,omitempty"`
	// Join is a table position, accepted only by ParseFilterForJoin
	// (spec/protocol.md §5.11.3).
	Join *int       `json:"join,omitempty"`
	Path []PathStep `json:"path,omitempty"`
	// ValueColumn names a column compared with in place of Value
	// (spec/protocol.md §5.4.2).
	ValueColumn *ColumnOperand `json:"value_column,omitempty"`
	// Group, when not nil, makes this a group: its items in parentheses,
	// with only Logic and Not besides (spec/protocol.md §5.4.2).
	Group []Condition `json:"group,omitempty"`
}

// ColumnOperand is a value_column: a column, and its table position on the
// join route only. Column is a pointer so an absent one is told from "".
type ColumnOperand struct {
	Column *string `json:"column"`
	Join   *int    `json:"join,omitempty"`
}

// opIsComparison reports whether op may compare with a value_column.
func opIsComparison(op string) bool {
	switch op {
	case "=", "!=", ">", "<", ">=", "<=":
		return true
	}
	return false
}

// checkValueColumn holds the value_column rules: a comparison op, a column,
// and no value or path beside it.
func checkValueColumn(at string, c Condition) error {
	switch {
	case c.ValueColumn.Column == nil:
		return filterErr("condition %s: value_column needs a column", at)
	case !opIsComparison(c.Op):
		return filterErr("condition %s: op %q takes no value_column; only =, !=, >, <, >= and <= compare two columns", at, c.Op)
	case c.Value != nil:
		return filterErr("condition %s: give value or value_column, not both", at)
	case c.Path != nil:
		return filterErr("condition %s: a path can't be compared with a value_column", at)
	}
	return nil
}

// IsGroup reports whether c is a group rather than a condition.
func (c Condition) IsGroup() bool { return c.Group != nil }

// position is an item's index, dotted through the groups around it ("1.0").
func position(prefix string, i int) string {
	if prefix == "" {
		return strconv.Itoa(i)
	}
	return prefix + "." + strconv.Itoa(i)
}

// PathStep is one step of a condition's path into a JSON column: an object
// key, or an array index when IsIndex.
type PathStep struct {
	Key     string
	Index   int
	IsIndex bool
}

func (s *PathStep) UnmarshalJSON(b []byte) error {
	if t := bytes.TrimLeft(b, " \t\r\n"); len(t) > 0 && t[0] == '"' {
		var key string
		if err := json.Unmarshal(b, &key); err != nil {
			return err
		}
		*s = PathStep{Key: key}
		return nil
	}
	var n float64
	if err := json.Unmarshal(b, &n); err != nil || string(bytes.TrimSpace(b)) == "null" {
		return fmt.Errorf("a path step must be a key string or an index from 0 to %d", MaxPathIndex)
	}
	if n != math.Trunc(n) || n < 0 || n > MaxPathIndex {
		return fmt.Errorf("path index %v is not a whole number from 0 to %d", n, MaxPathIndex)
	}
	*s = PathStep{Index: int(n), IsIndex: true}
	return nil
}

// checkPath refuses keys a path string could not hold literally, so no
// dialect escapes one (spec/protocol.md §5.4.2).
func checkPath(at string, path []PathStep) error {
	if len(path) < 1 || len(path) > MaxPathSteps {
		return filterErr("condition %s: path needs 1 to %d steps, got %d", at, MaxPathSteps, len(path))
	}
	for _, s := range path {
		if s.IsIndex {
			if s.Index < 0 || s.Index > MaxPathIndex {
				return filterErr("condition %s: path index %d is not from 0 to %d", at, s.Index, MaxPathIndex)
			}
			continue
		}
		if len(s.Key) < 1 || len(s.Key) > MaxPathKeyBytes {
			return filterErr("condition %s: path key must be 1 to %d bytes, got %d", at, MaxPathKeyBytes, len(s.Key))
		}
		if strings.IndexFunc(s.Key, func(r rune) bool { return r == '"' || r == '\\' || r < 0x20 }) >= 0 {
			return filterErr("condition %s: path key %q contains a quote, a backslash or a control character", at, s.Key)
		}
	}
	return nil
}

type FilterError struct {
	Reason string
}

func (e *FilterError) Error() string { return "invalid filter: " + e.Reason }

func filterErr(format string, args ...interface{}) *FilterError {
	return &FilterError{Reason: fmt.Sprintf(format, args...)}
}

// ParseFilter validates the JSON AST (spec/protocol.md §5.4.2); the frontend
// parses DSL text (spec/filter-dsl.md).
func ParseFilter(raw string) ([]Condition, error) {
	return parseFilter(raw, false)
}

// ParseFilterForJoin is ParseFilter for GET /api/tables/join: a condition
// may carry a join table position.
func ParseFilterForJoin(raw string) ([]Condition, error) {
	return parseFilter(raw, true)
}

var conditionKeys = keyShape{"logic": nil, "not": nil, "column": nil, "op": nil, "value": {"number": nil}, "join": nil, "path": nil, "group": nil,
	"value_column": {"column": nil, "join": nil}}

func init() { conditionKeys["group"] = conditionKeys }

// checkGroupKeys refuses a group that also carries a condition's field;
// the typed decode cannot tell an absent field from a zero one.
func checkGroupKeys(v any, prefix string) error {
	items, ok := v.([]any)
	if !ok {
		return nil
	}
	for i, item := range items {
		obj, ok := item.(map[string]any)
		if !ok {
			continue
		}
		group, isGroup := obj["group"]
		if !isGroup {
			continue
		}
		at := position(prefix, i)
		for k := range obj {
			if k != "logic" && k != "not" && k != "group" {
				return filterErr("condition %s: a group carries only logic, not and group", at)
			}
		}
		if err := checkGroupKeys(group, at); err != nil {
			return err
		}
	}
	return nil
}

// checkConditions holds the structural rules of spec/protocol.md §5.4.2
// that span items: logic on every item but the first of each array, group
// depth and size, the condition count; and per condition its op, value
// shape, path and, unless allowJoin, the absence of join.
func checkConditions(conditions []Condition, allowJoin bool) error {
	count := 0
	var walk func(items []Condition, prefix string, depth int) error
	walk = func(items []Condition, prefix string, depth int) error {
		for i, c := range items {
			at := position(prefix, i)
			switch {
			case i == 0 && c.Logic != nil && prefix == "":
				return filterErr("logic must be absent on the first condition")
			case i == 0 && c.Logic != nil:
				return filterErr("condition %s: logic must be absent on the first item of a group", at)
			case i > 0 && c.Logic == nil:
				return filterErr("condition %s is missing logic (\"AND\" or \"OR\")", at)
			case c.Logic != nil && *c.Logic != "AND" && *c.Logic != "OR":
				return filterErr("condition %s has invalid logic %q", at, *c.Logic)
			}
			if c.IsGroup() {
				if depth == MaxGroupDepth {
					return filterErr("condition %s: groups nest at most %d deep", at, MaxGroupDepth)
				}
				if len(c.Group) == 0 {
					return filterErr("condition %s: a group needs at least one item", at)
				}
				if c.Column != "" || c.Op != "" || c.Value != nil || c.Join != nil || c.Path != nil || c.ValueColumn != nil {
					return filterErr("condition %s: a group carries only logic, not and group", at)
				}
				if err := walk(c.Group, at, depth+1); err != nil {
					return err
				}
				continue
			}
			count++
			if (c.Join != nil || (c.ValueColumn != nil && c.ValueColumn.Join != nil)) && !allowJoin {
				return filterErr("join is only valid on the join route")
			}
			if !validOps[c.Op] {
				return filterErr("condition %s has invalid op %q", at, c.Op)
			}
			if c.ValueColumn != nil {
				if err := checkValueColumn(at, c); err != nil {
					return err
				}
			} else if err := checkValueShape(at, c.Op, c.Value); err != nil {
				return err
			}
			if c.Path != nil {
				if err := checkPath(at, c.Path); err != nil {
					return err
				}
			}
		}
		return nil
	}
	if err := walk(conditions, "", 0); err != nil {
		return err
	}
	if count > MaxConditions {
		return filterErr("too many conditions: %d (max %d)", count, MaxConditions)
	}
	return nil
}

func parseFilter(raw string, allowJoin bool) ([]Condition, error) {
	decoder := json.NewDecoder(strings.NewReader(raw))
	decoder.DisallowUnknownFields()
	var conditions []Condition
	if err := decoder.Decode(&conditions); err != nil {
		return nil, filterErr("filter must be a JSON array of conditions: %s", err)
	}
	if decoder.More() {
		return nil, filterErr("filter must be a single JSON array of conditions")
	}
	if err := checkKeys(raw, conditionKeys); err != nil {
		return nil, filterErr("filter must be a JSON array of conditions: %s", err)
	}
	var shape any
	if err := json.Unmarshal([]byte(raw), &shape); err == nil {
		if err := checkGroupKeys(shape, ""); err != nil {
			return nil, err
		}
	}
	if err := checkConditions(conditions, allowJoin); err != nil {
		return nil, err
	}
	return conditions, nil
}

// opSQL returns a literal allow-listed SQL fragment, never wire text (spec/protocol.md §5.4.2).
func opSQL(op string) string {
	switch op {
	case "=":
		return "="
	case "!=":
		return "!="
	case ">":
		return ">"
	case "<":
		return "<"
	case ">=":
		return ">="
	case "<=":
		return "<="
	case "LIKE":
		return "LIKE"
	case "ILIKE":
		return "ILIKE"
	case "IN":
		return "IN"
	case "BETWEEN":
		return "BETWEEN"
	case "IS NULL":
		return "IS NULL"
	case "IS NOT NULL":
		return "IS NOT NULL"
	default:
		panic("opSQL called with an op the validOps check should have rejected: " + op)
	}
}

// hexBytes is the bytes of a \x00ff value; false for any other text.
func hexBytes(v string) ([]byte, bool) {
	digits, ok := strings.CutPrefix(v, `\x`)
	if !ok {
		return nil, false
	}
	b, err := hex.DecodeString(digits)
	return b, err == nil
}
