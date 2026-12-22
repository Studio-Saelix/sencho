package main

// A rollback is repeated until it answers, so each of its steps leaves a state the
// next run reads correctly. These tests stop it before every rename and before every
// single deletion, then let the next run finish it.

import (
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"testing"
)

var errKilled = errors.New("killed")

// killableRemoveAll deletes one entry at a time and counts each against the move
// budget, so a run can be stopped between any two deletions. The order of a
// directory's entries is the filesystem's choice, so both orders are tried.
func killableRemoveAll(reverse bool, stops *int) func(string) error {
	var remove func(string) error
	remove = func(path string) error {
		info, err := os.Lstat(path)
		if os.IsNotExist(err) {
			return nil
		}
		if err != nil {
			return err
		}
		if info.IsDir() {
			names, err := listNames(path)
			if err != nil {
				return err
			}
			if reverse {
				slices.Reverse(names)
			}
			for _, name := range names {
				if err := remove(filepath.Join(path, name)); err != nil {
					return err
				}
			}
		}
		if !consumeMove() {
			*stops++
			return errKilled
		}
		return os.Remove(path)
	}
	return remove
}

// unsyncedJournal writes the journal without waiting for the disk.
type unsyncedJournal struct{ journalFile }

func (unsyncedJournal) Sync() error { return nil }

func skipSyncs(t *testing.T) {
	t.Helper()
	realSyncDir, realOpen := syncDir, openJournalTemp
	t.Cleanup(func() { syncDir, openJournalTemp = realSyncDir, realOpen })
	syncDir = func(string) error { return nil }
	openJournalTemp = func(path string) (journalFile, error) {
		file, err := realOpen(path)
		return unsyncedJournal{file}, err
	}
}

// snapshotTree reads every entry below root, so two states can be compared.
func snapshotTree(t *testing.T, root string) map[string]string {
	t.Helper()
	tree := map[string]string{}
	err := filepath.WalkDir(root, func(path string, entry os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(root, path)
		if err != nil {
			return err
		}
		if entry.IsDir() {
			tree[rel+"/"] = ""
			return nil
		}
		data, err := os.ReadFile(path)
		tree[rel] = string(data)
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	return tree
}

func rollbackFixture(t *testing.T) (request swapRequest, originals map[string]string) {
	t.Helper()
	originals = map[string]string{"app.db": "original", "conf/a.txt": "original-config", "keep.txt": "original-only"}
	request = setupVolume(t, originals, map[string]string{
		"app.db": "restored", "conf/a.txt": "restored-config", "new.txt": "restored-new",
	})
	if _, err := swapPrepare(request); err != nil {
		t.Fatalf("prepare: %v", err)
	}
	return request, originals
}

func assertOriginalsLive(t *testing.T, request swapRequest, originals map[string]string) {
	t.Helper()
	for name, want := range originals {
		data, err := os.ReadFile(filepath.Join(request.Root, name))
		if err != nil || string(data) != want {
			t.Fatalf("original %s = %q, %v; want %q in place", name, data, err, want)
		}
	}
}

func assertRolledBack(t *testing.T, request swapRequest, originals map[string]string) {
	t.Helper()
	assertOriginalsLive(t, request, originals)
	if got := volumeNames(t, request.Root); !reflect.DeepEqual(got, []string{"app.db", "conf", "keep.txt"}) {
		t.Fatalf("volume after the rollback = %v", got)
	}
	if exists(filepath.Join(request.Root, workDirPrefix+testIntent)) {
		t.Fatal("the work directory survived the rollback")
	}
}

func TestARollbackStoppedAtAnyStepIsFinishedByTheNext(t *testing.T) {
	killRollbackAtEveryStep(t)
}

// killRollbackAtEveryStep stops a rollback, and its repeat, before every rename and
// deletion, from every state a commit can be stopped in, then lets it finish.
func killRollbackAtEveryStep(t *testing.T) {
	t.Helper()
	skipSyncs(t)
	realRemoveAll := removeAll
	t.Cleanup(func() { removeAll, moveBudgetForTests, writeCommitMarkerForTests = realRemoveAll, -1, true })
	const commitMoves = 6
	deletionStops := 0
	for _, reverse := range []bool{false, true} {
		removeAll = killableRemoveAll(reverse, &deletionStops)
		for commitStop := 0; commitStop <= commitMoves; commitStop++ {
			for repeatStop := 0; repeatStop < 3; repeatStop++ {
				for stop, finished := 0, false; !finished; stop++ {
					request, originals := rollbackFixture(t)
					// The commit marker is withheld: past it there is no rollback.
					writeCommitMarkerForTests = false
					moveBudgetForTests = commitStop
					if _, err := swapCommit(request); err != nil {
						t.Fatalf("commit stopped at %d: %v", commitStop, err)
					}
					// A journal write that failed leaves its temporary file.
					writeFile(t, filepath.Join(request.Root, workDirPrefix+testIntent, planFileName+journalTempSuffix), "{")
					// Killed, repeated, killed again, then left to finish.
					for run, budget := range []int{stop, repeatStop, -1} {
						if run > 0 {
							assertStatusLeadsToARepeat(t, request)
						}
						moveBudgetForTests = budget
						report, err := swapRollback(request)
						if err != nil && !errors.Is(err, errKilled) {
							t.Fatalf("commit %d, kills %d and %d: rollback: %v", commitStop, stop, repeatStop, err)
						}
						if run == 0 && err == nil && report.Status == statusRolledBack {
							finished = true
						}
					}
					assertRolledBack(t, request, originals)
				}
			}
		}
	}
	if deletionStops == 0 {
		t.Fatal("no run was stopped inside a deletion")
	}
}

// assertStatusLeadsToARepeat reads the state as the node does before it repeats a
// rollback: `inconsistent` would end the restore there. Only an empty work directory
// may read so, because nothing is left in it to explain it.
func assertStatusLeadsToARepeat(t *testing.T, request swapRequest) {
	t.Helper()
	report, err := swapStatus(request)
	if err != nil {
		t.Fatalf("status before a repeat: %v", err)
	}
	if report.Status != statusInconsistent {
		return
	}
	if left, err := listNames(filepath.Join(request.Root, workDirPrefix+testIntent)); err != nil || len(left) > 0 {
		t.Fatalf("status before a repeat = inconsistent with %v, %v left in the work directory", left, err)
	}
}

// The removal of the restored copy can stop with any part of it gone, with a journal
// or without one. The originals are all back by then, and the entry at the root under
// a removed name is an original.
func TestARollbackWithAHalfRemovedCopyIsFinished(t *testing.T) {
	names := []string{"app.db", "conf", "new.txt"}
	for gone := 0; gone < 1<<len(names); gone++ {
		for _, journal := range []bool{true, false} {
			request, originals := rollbackFixture(t)
			workDir, incomingRoot, originalDir, planPath := paths(request)
			if err := os.Mkdir(originalDir, 0o700); err != nil {
				t.Fatal(err)
			}
			for i, name := range names {
				if gone&(1<<i) != 0 {
					if err := os.RemoveAll(filepath.Join(incomingRoot, name)); err != nil {
						t.Fatal(err)
					}
				}
			}
			want := statusPlanned
			if gone != 0 {
				want = statusRolledBack
			}
			if !journal {
				want = statusInconsistent
				if err := os.Remove(planPath); err != nil {
					t.Fatal(err)
				}
			}
			if report, err := swapStatus(request); err != nil || report.Status != want {
				t.Errorf("gone %03b, journal %t: status = %+v, %v; want %s", gone, journal, report, err, want)
			}
			if report, err := swapRollback(request); err != nil || report.Status != statusRolledBack {
				t.Fatalf("gone %03b, journal %t: rollback = %+v, %v", gone, journal, report, err)
			}
			assertRolledBack(t, request, originals)
			if exists(workDir) {
				t.Fatal("the work directory survived")
			}
		}
	}
}

// Part of the restored copy is gone, so there is no complete set to go forward to.
func TestACommitRefusesAHalfRemovedCopy(t *testing.T) {
	request, originals := rollbackFixture(t)
	_, incomingRoot, _, _ := paths(request)
	if err := os.Remove(filepath.Join(incomingRoot, "app.db")); err != nil {
		t.Fatal(err)
	}
	if report, err := swapCommit(request); err == nil {
		t.Fatalf("commit = %+v, want a refusal", report)
	}
	assertOriginalsLive(t, request, originals)
}

// What cannot be told is left as it is: every entry stays where it was found.
func TestARollbackThatCannotTellLeavesTheVolumeAsItIs(t *testing.T) {
	cases := map[string]func(t *testing.T, incomingRoot, originalDir, planPath, root string){
		// Nothing explains an original in the work directory.
		"an original held with no journal": func(t *testing.T, _, originalDir, planPath, root string) {
			if err := errors.Join(
				os.Mkdir(originalDir, 0o700),
				os.Rename(filepath.Join(root, "keep.txt"), filepath.Join(originalDir, "keep.txt")),
				os.Remove(planPath),
			); err != nil {
				t.Fatal(err)
			}
		},
		// The copy under a restored name is an original, and the root has no such entry.
		"an original among the restored copies": func(t *testing.T, incomingRoot, _, _, root string) {
			if err := errors.Join(
				os.RemoveAll(filepath.Join(incomingRoot, "app.db")),
				os.Rename(filepath.Join(root, "app.db"), filepath.Join(incomingRoot, "app.db")),
			); err != nil {
				t.Fatal(err)
			}
		},
		// Part of the restored copy is gone while an original is still away.
		"a restored entry gone before the originals are back": func(t *testing.T, incomingRoot, originalDir, _, root string) {
			if err := errors.Join(
				os.Mkdir(originalDir, 0o700),
				os.Rename(filepath.Join(root, "keep.txt"), filepath.Join(originalDir, "keep.txt")),
				os.Remove(filepath.Join(incomingRoot, "new.txt")),
			); err != nil {
				t.Fatal(err)
			}
		},
	}
	for name, arrange := range cases {
		t.Run(name, func(t *testing.T) {
			request, _ := rollbackFixture(t)
			_, incomingRoot, originalDir, planPath := paths(request)
			arrange(t, incomingRoot, originalDir, planPath, request.Root)
			before := snapshotTree(t, request.Root)
			for range 2 {
				if report, err := swapStatus(request); err != nil || report.Status != statusInconsistent {
					t.Fatalf("status = %+v, %v; want inconsistent", report, err)
				}
				if report, err := swapRollback(request); err == nil {
					t.Fatalf("rollback = %+v, want a refusal", report)
				}
			}
			if after := snapshotTree(t, request.Root); !reflect.DeepEqual(before, after) {
				t.Fatalf("the refused rollback changed the volume:\n before %v\n after  %v", before, after)
			}
		})
	}
}

// Once the originals are back, the only way on is to finish the removal.
func TestARolledBackSwapCannotGoForward(t *testing.T) {
	request, originals := rollbackFixture(t)
	realRemoveAll := removeAll
	t.Cleanup(func() { removeAll = realRemoveAll })
	removeAll = func(string) error { return errKilled }
	if _, err := swapRollback(request); !errors.Is(err, errKilled) {
		t.Fatalf("rollback = %v, want it stopped at its first deletion", err)
	}
	removeAll = realRemoveAll
	for name, step := range map[string]func(swapRequest) (swapReport, error){
		"prepare": swapPrepare, "commit": swapCommit, "cleanup": swapCleanup,
	} {
		if report, err := step(request); err == nil {
			t.Fatalf("%s = %+v after the rollback, want a refusal", name, report)
		}
	}
	if report, err := swapStatus(request); err != nil || report.Status != statusRolledBack {
		t.Fatalf("status = %+v, %v; want rolled_back", report, err)
	}
	if report, err := swapRollback(request); err != nil || report.Status != statusRolledBack {
		t.Fatalf("repeated rollback = %+v, %v", report, err)
	}
	assertRolledBack(t, request, originals)
}
