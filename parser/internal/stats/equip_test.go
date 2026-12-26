package stats

import (
	"testing"
	"time"

	dem "github.com/markus-wa/demoinfocs-golang/v5/pkg/demoinfocs"
)

// clockParser is a parser that only knows the time.
type clockParser struct{ dem.Parser }

func (clockParser) CurrentTime() time.Duration { return time.Minute }

// The equipment is read once per round, so every way a round begins must ask for it again.
func TestEveryRoundReadsItsOwnEquipment(t *testing.T) {
	c := collectedRounds(0)
	c.p = clockParser{}
	for i := 0; i < 2; i++ {
		c.startRound()
		if c.log.equipRead {
			t.Fatalf("round %d started with the last round's equipment marked as read", i+1)
		}
		c.log.equipRead = true
	}
	c.voidRound(1)
	if c.log.equipRead {
		t.Fatal("a voided round kept its equipment")
	}
}
