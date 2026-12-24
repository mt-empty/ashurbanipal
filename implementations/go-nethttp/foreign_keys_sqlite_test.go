//go:build sqlite

package ashurbanipal

import (
	"context"
	"database/sql"
	"errors"
	"path/filepath"
	"reflect"
	"slices"
	"testing"
)

// Names come from the catalog, not from the key's DDL, and a key to a view or
// a missing table is left out (spec/protocol.md §5.9, §5.14).
func TestSQLiteForeignKeysListsEachKeyBetweenTablesInCatalogSpelling(t *testing.T) {
	db, err := sql.Open("sqlite", filepath.Join(t.TempDir(), "keys.db"))
	if err != nil {
		t.Fatalf("opening sqlite db: %v", err)
	}
	t.Cleanup(func() { db.Close() })
	if _, err := db.Exec(`
		create table Users (Id integer primary key, Code text unique);
		create table Bins (Wh text, Bin text, primary key (Bin, Wh));
		create table bare (note text);
		create view user_ids as select Id from Users;
		create table links (
		    id integer primary key,
		    Parent_Id integer references LINKS(ID),
		    owner integer references users,
		    code text references USERS(CODE),
		    wh text, bin text,
		    bare_row integer references bare,
		    twice integer generated always as (id * 2) virtual references users(id),
		    through_view integer references user_ids(id),
		    nowhere integer references no_such_table(id),
		    foreign key (bin, wh) references bins,
		    foreign key (WH, BIN) references bins(WH, BIN)
		);`); err != nil {
		t.Fatalf("creating schema: %v", err)
	}
	source := NewSQLiteSource(db, 5)

	var got []string
	for _, text := range foreignKeyTexts(t, source, nil) {
		got = append(got, text[len("fk_N: "):])
	}
	slices.Sort(got)
	want := []string{
		"links -> Bins (bin=Bin, wh=Wh)",
		"links -> Bins (wh=Wh, bin=Bin)",
		"links -> Users (code=Code)",
		"links -> Users (owner=Id)",
		"links -> Users (twice=Id)",
		"links -> bare (bare_row=rowid)",
		"links -> links (Parent_Id=id)",
	}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("got %q, want %q", got, want)
	}

	if got := referrerNames(t, source, nil, "Users"); !reflect.DeepEqual(got, []string{"links", "links", "links"}) {
		t.Errorf("ReferencedBy(Users) = %q, want links three times", got)
	}
	if got := referrerNames(t, source, nil, "user_ids"); len(got) != 0 {
		t.Errorf("ReferencedBy(user_ids) = %q, want none for a view", got)
	}
	other := "other"
	if _, err := source.ForeignKeys(context.Background(), &other); !errors.As(err, new(*NotAllowedError)) {
		t.Errorf("ForeignKeys(other) = %v, want NotAllowedError", err)
	}
}

// stale is a view over a dropped table, so reading its columns fails.
func TestSQLiteOutgoingForeignKeysAreNamedAsInTheCatalog(t *testing.T) {
	db, err := sql.Open("sqlite", filepath.Join(t.TempDir(), "keys.db"))
	if err != nil {
		t.Fatalf("opening sqlite db: %v", err)
	}
	t.Cleanup(func() { db.Close() })
	if _, err := db.Exec(`
		create table Users (Id integer primary key, Code text unique);
		create table scratch (id integer);
		create view stale as select id from scratch;
		drop table scratch;
		create table links (
		    code text references USERS(CODE),
		    owner integer references users,
		    nowhere integer references No_Such_Table(ID),
		    through_view integer references STALE(ID)
		);`); err != nil {
		t.Fatalf("creating schema: %v", err)
	}
	source := NewSQLiteSource(db, 5)

	data, err := source.QueryTable(context.Background(), nil, "links", QueryOpts{Limit: 10})
	if err != nil {
		t.Fatalf("QueryTable: %v", err)
	}
	references := map[string]ColumnRef{}
	for _, c := range data.Columns {
		if c.References != nil {
			references[c.Name] = *c.References
		}
	}
	wantReferences := map[string]ColumnRef{
		"code":  {Table: "Users", Column: "Code"},
		"owner": {Table: "Users", Column: "Id"},
	}
	if !reflect.DeepEqual(references, wantReferences) {
		t.Errorf("references = %+v, want %+v", references, wantReferences)
	}

	structure, err := source.Structure(context.Background(), nil, "links")
	if err != nil {
		t.Fatalf("Structure: %v", err)
	}
	var keys []string
	for _, k := range structure.Constraints.ForeignKeys {
		keys = append(keys, k.Columns[0].From+" -> "+k.Table+"."+k.Columns[0].To)
	}
	slices.Sort(keys)
	wantKeys := []string{
		"code -> Users.Code",
		"nowhere -> No_Such_Table.ID",
		"owner -> Users.Id",
		"through_view -> STALE.ID",
	}
	if !reflect.DeepEqual(keys, wantKeys) {
		t.Errorf("structure keys = %q, want %q", keys, wantKeys)
	}
}
