package main

// A step takes its direction from whether the journal and the work directory are
// there. These tests refuse those reads, and check that the step answers an error,
// changes nothing and can be repeated.

import (
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"syscall"
	"testing"
)

type swapStep struct {
	name string
	run  func(swapRequest) (swapReport, error)
}

// settlingSteps are the steps whose success, or whose `absent`, settles a restore.
var settlingSteps = []swapStep{{"status", swapStatus}, {"rollback", swapRollback}, {"cleanup", swapCleanup}}

// refuseReads makes every read of the given paths fail until the returned call.
func refuseReads(t *testing.T, refusal error, refused ...string) (restore func()) {
	t.Helper()
	real := lstatEntry
	restore = func() { lstatEntry = real }
	t.Cleanup(restore)
	lstatEntry = func(path string) (os.FileInfo, error) {
		for _, name := range refused {
			if path == name {
				return nil, &os.PathError{Op: "lstat", Path: path, Err: refusal}
			}
		}
		return real(path)
	}
	return restore
}

func assertRefusedUnchanged(t *testing.T, request swapRequest, refusal error, steps []swapStep) {
	t.Helper()
	before := snapshotTree(t, request.Root)
	for _, step := range steps {
		if report, err := step.run(request); !errors.Is(err, refusal) {
			t.Errorf("%s = %+v, %v; want %v", step.name, report, err, refusal)
		}
	}
	if after := snapshotTree(t, request.Root); !reflect.DeepEqual(before, after) {
		t.Fatalf("a refused step changed the volume:\n before %v\n after  %v", before, after)
	}
}

func TestAJournalThatCannotBeReadIsNotAnAbsentOne(t *testing.T) {
	for _, refusal := range []error{syscall.EIO, syscall.EACCES} {
		for name, refusedOf := range map[string]func(workDir, planPath string) []string{
			"journal":                    func(_, planPath string) []string { return []string{planPath} },
			"journal and work directory": func(workDir, planPath string) []string { return []string{planPath, workDir} },
		} {
			t.Run(name+", "+refusal.Error(), func(t *testing.T) {
				request, originals := committedMoves(t)
				workDir, _, _, planPath := paths(request)
				readAgain := refuseReads(t, refusal, refusedOf(workDir, planPath)...)
				assertRefusedUnchanged(t, request, refusal, append([]swapStep{{"prepare", swapPrepare}}, settlingSteps...))
				readAgain()
				if report, err := swapRollback(request); err != nil || report.Status != statusRolledBack {
					t.Fatalf("rollback once the volume can be read = %+v, %v", report, err)
				}
				assertRolledBack(t, request, originals)
			})
		}
	}
}

func TestAWorkDirectoryThatCannotBeReadIsNotAnAbsentOne(t *testing.T) {
	request, originals := rollbackFixture(t)
	workDir, _, _, planPath := paths(request)
	if err := os.Remove(planPath); err != nil {
		t.Fatal(err)
	}
	readAgain := refuseReads(t, syscall.EIO, workDir)
	assertRefusedUnchanged(t, request, syscall.EIO, settlingSteps)
	readAgain()
	if report, err := swapRollback(request); err != nil || report.Status != statusRolledBack {
		t.Fatalf("rollback once the volume can be read = %+v, %v", report, err)
	}
	assertRolledBack(t, request, originals)
}

func TestAMarkThatCannotBeReadIsNotAnAbsentOne(t *testing.T) {
	request, originals := rollbackFixture(t)
	workDir, _, _, _ := paths(request)
	if err := markRolledBack(workDir); err != nil {
		t.Fatal(err)
	}
	readAgain := refuseReads(t, syscall.EIO, filepath.Join(workDir, rolledBackFileName))
	assertRefusedUnchanged(t, request, syscall.EIO, []swapStep{{"prepare", swapPrepare}, {"status", swapStatus}, {"rollback", swapRollback}})
	readAgain()
	if report, err := swapRollback(request); err != nil || report.Status != statusRolledBack {
		t.Fatalf("rollback once the volume can be read = %+v, %v", report, err)
	}
	assertRolledBack(t, request, originals)
}

func TestAVolumeRootThatIsNotThereIsAnError(t *testing.T) {
	request := swapRequest{Root: filepath.Join(t.TempDir(), "absent"), ID: testIntent}
	for _, step := range settlingSteps {
		if report, err := step.run(request); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("%s = %+v, %v; want the root reported as not there", step.name, report, err)
		}
	}
}

// What really is not there keeps its answer.
func TestAVolumeWithNoJournalKeepsItsAnswers(t *testing.T) {
	for name, want := range map[string]struct {
		workDir                   bool
		status, rollback, cleanup string
	}{
		"no work directory":       {false, "absent", statusRolledBack, statusCleaned},
		"an empty work directory": {true, statusInconsistent, statusRolledBack, ""},
	} {
		t.Run(name, func(t *testing.T) {
			request := swapRequest{Root: t.TempDir(), ID: testIntent}
			writeFile(t, filepath.Join(request.Root, "app.db"), "original")
			workDir, _, _, _ := paths(request)
			if want.workDir {
				if err := os.Mkdir(workDir, 0o700); err != nil {
					t.Fatal(err)
				}
			}
			if report, err := swapStatus(request); err != nil || report.Status != want.status {
				t.Fatalf("status = %+v, %v; want %s", report, err, want.status)
			}
			if report, err := swapCleanup(request); report.Status != want.cleanup || (err != nil) != (want.cleanup == "") {
				t.Fatalf("cleanup = %+v, %v; want %q", report, err, want.cleanup)
			}
			if report, err := swapRollback(request); err != nil || report.Status != want.rollback {
				t.Fatalf("rollback = %+v, %v; want %s", report, err, want.rollback)
			}
			if exists(workDir) || readFile(t, filepath.Join(request.Root, "app.db")) != "original" {
				t.Fatal("the rollback left the work directory or changed the data")
			}
		})
	}
}

// refuseNthRead refuses one read of path, the nth, and reports whether it was reached.
func refuseNthRead(t *testing.T, path string, nth int) (reached func() bool, restore func()) {
	t.Helper()
	real, reads := lstatEntry, 0
	restore = func() { lstatEntry = real }
	t.Cleanup(restore)
	lstatEntry = func(name string) (os.FileInfo, error) {
		if name == path {
			if reads++; reads == nth {
				return nil, &os.PathError{Op: "lstat", Path: name, Err: syscall.EIO}
			}
		}
		return real(name)
	}
	return func() bool { return reads >= nth }, restore
}

// A commit reads where each entry is before it moves it. Whichever of those reads is
// refused, a commit that answers `swapped` has the whole restored copy live and every
// original set aside, and one that answers an error finishes when it is repeated.
func TestACommitWithARefusedReadIsCompleteOrRepeatable(t *testing.T) {
	skipSyncs(t)
	t.Cleanup(func() { moveBudgetForTests = -1 })
	live := map[string]string{"app.db": "restored", "conf/a.txt": "restored-config", "new.txt": "restored-new"}
	for _, movedBefore := range []int{0, 2, 4} {
		for _, entry := range []string{
			"incoming/data/app.db", "incoming/data/conf", "incoming/data/new.txt",
			"original/app.db", "original/conf", "original/keep.txt",
		} {
			for nth, more := 1, true; more; nth++ {
				request, originals := rollbackFixture(t)
				workDir, _, originalDir, _ := paths(request)
				moveBudgetForTests = movedBefore
				if _, err := swapCommit(request); err != nil {
					t.Fatal(err)
				}
				moveBudgetForTests = -1
				reached, readAgain := refuseNthRead(t, filepath.Join(workDir, entry), nth)
				report, err := swapCommit(request)
				more = reached()
				readAgain()
				if err != nil {
					report, err = swapCommit(request)
				}
				if err != nil || report.Status != statusSwapped {
					t.Fatalf("%d moved, read %d of %s refused: commit = %+v, %v", movedBefore, nth, entry, report, err)
				}
				for root, want := range map[string]map[string]string{request.Root: live, originalDir: originals} {
					for name, content := range want {
						if data, err := os.ReadFile(filepath.Join(root, name)); err != nil || string(data) != content {
							t.Errorf("%d moved, read %d of %s refused: %s = %q, %v; want %q", movedBefore, nth, entry, name, data, err, content)
						}
					}
				}
			}
		}
	}
}
