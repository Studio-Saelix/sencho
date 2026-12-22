package main

// A rollback that has nothing left to move must settle whatever the filesystem
// refuses it: repeating it would meet the same refusal, and until it answers the
// workloads stay stopped. These tests refuse the journal's rename and the directory
// syncs, and check that the rollback finishes with every original in place.

import (
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"syscall"
	"testing"
	"time"
)

// refuseMark is a full disk on a filesystem that needs space for a rename.
func refuseMark(t *testing.T) {
	t.Helper()
	real := renameJournal
	t.Cleanup(func() { renameJournal = real })
	renameJournal = func(from, to string) error {
		return &os.LinkError{Op: "rename", Old: from, New: to, Err: syscall.ENOSPC}
	}
}

func refuseDirSyncs(t *testing.T, refusal error) {
	t.Helper()
	real := syncDir
	t.Cleanup(func() { syncDir = real })
	syncDir = func(string) error { return refusal }
}

// committedMoves leaves every restored entry live and every original in the work
// directory, with no commit marker: the state a rollback moves the most in.
func committedMoves(t *testing.T) (swapRequest, map[string]string) {
	t.Helper()
	request, originals := rollbackFixture(t)
	t.Cleanup(func() { writeCommitMarkerForTests = true })
	writeCommitMarkerForTests = false
	if _, err := swapCommit(request); err != nil {
		t.Fatal(err)
	}
	return request, originals
}

func TestARollbackSettlesWhenItsMarkCannotBeWritten(t *testing.T) {
	request, originals := rollbackFixture(t)
	refuseMark(t)
	// The journal still gives the root's own time back when it was never renamed.
	plan, err := readPlan(filepath.Join(request.Root, workDirPrefix+testIntent, planFileName))
	if err != nil {
		t.Fatal(err)
	}
	if report, err := swapRollback(request); err != nil || report.Status != statusRolledBack {
		t.Fatalf("rollback = %+v, %v; want rolled_back", report, err)
	}
	assertRolledBack(t, request, originals)
	info, err := os.Stat(request.Root)
	if err != nil || !info.ModTime().Equal(time.Unix(0, plan.OriginalRoot.Mtime)) {
		t.Fatalf("the root's modification time = %v, %v; want the original one", info.ModTime(), err)
	}
}

// Without the mark the journal still describes the copy while it is removed, so the
// next run has to read a half removed copy as rolled back.
func TestARollbackWithoutItsMarkStoppedAtAnyStepIsFinishedByTheNext(t *testing.T) {
	refuseMark(t)
	killRollbackAtEveryStep(t)
}

func TestARollbackSettlesWhenADirectorySyncIsRefused(t *testing.T) {
	for name, refusal := range map[string]error{"not supported": syscall.EINVAL, "failing disk": syscall.EIO} {
		t.Run(name, func(t *testing.T) {
			originals := map[string]string{"app.db": "original", "conf/a.txt": "original-config", "keep.txt": "original-only"}
			request := setupVolume(t, originals, map[string]string{"app.db": "restored", "new.txt": "restored-new"})
			refuseDirSyncs(t, refusal)
			// The journal is in place by the time its directory's sync is refused.
			if report, err := swapPrepare(request); !errors.Is(err, refusal) {
				t.Fatalf("prepare = %+v, %v; want the refusal", report, err)
			}
			if !exists(filepath.Join(request.Root, workDirPrefix+testIntent, planFileName)) {
				t.Fatal("prepare left no journal, so the rollback has nothing to prove")
			}
			if report, err := swapRollback(request); err != nil || report.Status != statusRolledBack {
				t.Fatalf("rollback = %+v, %v; want rolled_back", report, err)
			}
			assertRolledBack(t, request, originals)
		})
	}
}

func TestARollbackPutsOriginalsBackWhenASyncStartsToBeRefused(t *testing.T) {
	request, originals := committedMoves(t)
	refuseDirSyncs(t, syscall.EIO)
	refuseMark(t)
	if report, err := swapRollback(request); err != nil || report.Status != statusRolledBack {
		t.Fatalf("rollback = %+v, %v; want rolled_back", report, err)
	}
	assertRolledBack(t, request, originals)
}

// An original that is among the restored copies, and not at the root, stops a rollback
// before it changes anything. The state read from the directories already refuses it.
// The proof that lets a rollback go on without its mark is checked here on its own.
func TestARollbackStopsWhileAnOriginalIsNotBack(t *testing.T) {
	request, _ := rollbackFixture(t)
	refuseMark(t)
	_, incomingRoot, originalDir, _ := paths(request)
	if err := errors.Join(
		os.Remove(filepath.Join(incomingRoot, "app.db")),
		os.Rename(filepath.Join(request.Root, "app.db"), filepath.Join(incomingRoot, "app.db")),
	); err != nil {
		t.Fatal(err)
	}
	before := snapshotTree(t, request.Root)
	if err := proveOriginalsBack(request.Root, originalDir, []string{"app.db", "conf", "keep.txt"}); err == nil {
		t.Fatal("an original among the restored copies was taken for one that is back")
	}
	if report, err := swapRollback(request); err == nil {
		t.Fatalf("rollback = %+v, want a refusal", report)
	}
	if after := snapshotTree(t, request.Root); !reflect.DeepEqual(before, after) {
		t.Fatalf("the refused rollback changed the volume:\n before %v\n after  %v", before, after)
	}
}

// An entry is on disk in its new directory before the directory it left is synced.
func TestARollbackSyncsTheRootBeforeTheDirectoriesItEmptied(t *testing.T) {
	request, _ := committedMoves(t)
	workDir, incomingRoot, originalDir, _ := paths(request)
	real := syncDir
	t.Cleanup(func() { syncDir = real })
	var synced []string
	syncDir = func(path string) error {
		synced = append(synced, path)
		return nil
	}
	if _, err := swapRollback(request); err != nil {
		t.Fatal(err)
	}
	if want := []string{request.Root, originalDir, incomingRoot, workDir, request.Root}; !reflect.DeepEqual(synced, want) {
		t.Fatalf("synced %v, want %v", synced, want)
	}
}
