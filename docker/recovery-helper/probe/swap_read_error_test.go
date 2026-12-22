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
