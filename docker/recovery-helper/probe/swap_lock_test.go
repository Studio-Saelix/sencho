package main

// One restore step at a time changes a volume. These tests run real processes,
// because the lock that keeps two steps apart belongs to a process.

import (
	"bufio"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"syscall"
	"testing"
)

const atTheMark = "at the mark"

// TestSwapStepProcess is the helper process of the tests below, not a test. It runs
// one step, and stops at the journal's mark when it is asked to.
func TestSwapStepProcess(t *testing.T) {
	step := os.Getenv("SENCHO_PROBE_LOCK_STEP")
	if step == "" {
		return
	}
	if os.Getenv("SENCHO_PROBE_LOCK_WAIT") != "" {
		renameJournal = func(from, to string) error {
			fmt.Println(atTheMark)
			if _, err := io.ReadAll(os.Stdin); err != nil {
				return err
			}
			return os.Rename(from, to)
		}
	}
	runSwap([]string{step, "--root", os.Getenv("SENCHO_PROBE_LOCK_ROOT"), "--id", testIntent})
}

func stepProcess(request swapRequest, step string, env ...string) *exec.Cmd {
	cmd := exec.Command(os.Args[0], "-test.run=^TestSwapStepProcess$")
	cmd.Env = append(append(os.Environ(), "SENCHO_PROBE_LOCK_STEP="+step, "SENCHO_PROBE_LOCK_ROOT="+request.Root), env...)
	return cmd
}

func TestASecondRollbackIsKeptOutWhileOneRuns(t *testing.T) {
	for _, killed := range []bool{false, true} {
		t.Run(fmt.Sprintf("first killed %t", killed), func(t *testing.T) {
			request, originals := committedMoves(t)
			first := stepProcess(request, "rollback", "SENCHO_PROBE_LOCK_WAIT=1")
			release, err := first.StdinPipe()
			if err != nil {
				t.Fatal(err)
			}
			answers, err := first.StdoutPipe()
			if err != nil {
				t.Fatal(err)
			}
			if err := first.Start(); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = first.Process.Kill() })
			lines := bufio.NewReader(answers)
			if line, err := lines.ReadString('\n'); err != nil || line != atTheMark+"\n" {
				t.Fatalf("the first rollback said %q, %v; want it at its mark", line, err)
			}

			before := snapshotTree(t, request.Root)
			for _, step := range []string{"prepare", "commit", "rollback", "cleanup"} {
				out, err := stepProcess(request, step).CombinedOutput()
				if err == nil || !strings.Contains(string(out), "another restore step is running") {
					t.Fatalf("%s beside a running rollback = %s, %v; want it kept out", step, out, err)
				}
			}
			if after := snapshotTree(t, request.Root); !reflect.DeepEqual(before, after) {
				t.Fatalf("a step that was kept out changed the volume:\n before %v\n after  %v", before, after)
			}
			// Reading the state changes nothing, so it is always answered.
			if out, err := stepProcess(request, "status").CombinedOutput(); err != nil {
				t.Fatalf("status beside a running rollback = %s, %v", out, err)
			}

			if killed {
				if err := first.Process.Kill(); err != nil {
					t.Fatal(err)
				}
				_ = first.Wait()
			} else {
				if err := release.Close(); err != nil {
					t.Fatal(err)
				}
				if line, err := lines.ReadString('\n'); err != nil || !strings.Contains(line, `"status":"rolled_back"`) {
					t.Fatalf("the first rollback answered %q, %v", line, err)
				}
				if err := first.Wait(); err != nil {
					t.Fatal(err)
				}
			}
			assertOriginalsLive(t, request, originals)
			if out, err := stepProcess(request, "rollback").CombinedOutput(); err != nil || !strings.Contains(string(out), `"status":"rolled_back"`) {
				t.Fatalf("the repeated rollback = %s, %v", out, err)
			}
			assertRolledBack(t, request, originals)
		})
	}
}

func TestAVolumeThatCannotBeLockedIsStillRolledBack(t *testing.T) {
	real := flock
	t.Cleanup(func() { flock = real })
	for _, refusal := range []syscall.Errno{syscall.ENOLCK, syscall.EOPNOTSUPP, syscall.EINVAL, syscall.ENOSYS, syscall.EIO} {
		t.Run(refusal.Error(), func(t *testing.T) {
			request, originals := committedMoves(t)
			flock = func(int, int) error { return refusal }
			runSwap([]string{"rollback", "--root", request.Root, "--id", testIntent})
			assertRolledBack(t, request, originals)
		})
	}
	if err := lockVolumeRoot(filepath.Join(t.TempDir(), "absent")); err != nil {
		t.Fatalf("a root that cannot be opened = %v; want the step to answer for it", err)
	}
}
