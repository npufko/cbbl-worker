package stats

import (
	"reflect"
	"testing"
)

func TestPathStepsFromTheSampleBefore(t *testing.T) {
	s := &pathState{path: &Path{}}
	s.add(2, [4]int{100, -50, 0, 23}) // joined late
	s.add(3, [4]int{103, -52, 0, 1})  // turned through zero, the short way
	s.add(6, [4]int{103, -52, 1, 23}) // two samples missing from the demo
	s.add(6, [4]int{0, 0, 0, 0})      // the same sample again
	want := []int{100, -50, 0, -1, 3, -2, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, -2}
	if s.path.From != 2 || !reflect.DeepEqual(s.path.P, want) {
		t.Fatalf("from %d, %v", s.path.From, s.path.P)
	}
	s.done = true
	s.add(7, [4]int{1, 1, 1, 1})
	if len(s.path.P) != len(want) {
		t.Fatal("a dead player moved")
	}
}
