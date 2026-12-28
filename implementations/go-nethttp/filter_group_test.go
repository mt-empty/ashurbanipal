package ashurbanipal

import (
	"slices"
	"strings"
	"testing"
)

func TestFilterGroupsParseAndErrorsNameADottedPosition(t *testing.T) {
	conds, err := ParseFilter(`[{"column":"a","op":"IS NULL"},{"logic":"OR","not":true,"group":[{"column":"b","op":"=","value":"1"}]}]`)
	if err != nil {
		t.Fatal(err)
	}
	if g := conds[1]; !g.IsGroup() || !g.Not || len(g.Group) != 1 {
		t.Fatalf("expected a negated group of one: %+v", g)
	}
	for raw, want := range map[string]string{
		`[{"group":[{"column":"a","op":"IS NULL"},{"column":"b","op":"IS NULL"}]}]`: "condition 0.1 is missing logic",
		`[{"group":[{"column":"a","op":"=","value":["x"]}]}]`:                       "condition 0.0: ",
		`[{"op":"IS NULL","group":[{"column":"a","op":"IS NULL"}]}]`:                "a group carries only",
		`[{"group":[{"column":"a","join":0,"op":"IS NULL"}]}]`:                      "join is only valid",
	} {
		if _, err := ParseFilter(raw); err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("%s: got %v, want %q", raw, err, want)
		}
	}
	if _, err := ParseFilterForJoin(`[{"group":[{"column":"a","join":0,"op":"IS NULL"}]}]`); err != nil {
		t.Errorf("join inside a group on the join route: %v", err)
	}
}

func TestDeepGroupNestingIsAnErrorNotACrash(t *testing.T) {
	deep := "[" + strings.Repeat(`{"group":[`, 20000) + `{"column":"a","op":"IS NULL"}` + strings.Repeat("]}", 20000) + "]"
	if _, err := ParseFilter(deep); err == nil {
		t.Fatal("accepted a filter nested 20000 deep")
	}
}

func TestAValueKeepsHowItWasTyped(t *testing.T) {
	conds, err := ParseFilter(`[{"column":"a","op":"IN","value":["60",{"number":"-0.50"},true,false]},` +
		`{"logic":"AND","column":"a","op":"=","value":{"number":"+7."}}]`)
	if err != nil {
		t.Fatal(err)
	}
	want := []FilterLiteral{{LiteralText, "60"}, {LiteralNumber, "-0.50"}, {LiteralBool, "true"}, {LiteralBool, "false"}}
	if got := conds[0].Value.Items; !slices.Equal(got, want) {
		t.Errorf("list = %+v, want %+v", got, want)
	}
	if got := conds[1].Value.Items; !slices.Equal(got, []FilterLiteral{{LiteralNumber, "+7."}}) {
		t.Errorf("one number = %+v", got)
	}
	for _, number := range []string{"", ".", "+", "1e", "1e+", "0x10", "1_000", "NaN", "1\n", "1 "} {
		if _, err := ParseFilter(`[{"column":"a","op":"=","value":{"number":"` + number + `"}}]`); err == nil {
			t.Errorf("%q was read as a number", number)
		}
	}
	if _, err := ParseFilter(`[{"column":"a","op":"=","value":{"Number":"1"}}]`); err == nil {
		t.Error("a key spelled in another case must be rejected")
	}
}
