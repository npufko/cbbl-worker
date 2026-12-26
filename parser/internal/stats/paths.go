package stats

import (
	"math"

	"github.com/markus-wa/demoinfocs-golang/v5/pkg/demoinfocs/common"
)

// Movement: where every living player stood, sampled on one clock per round from the end of freeze time, for the
// match page's replay. Kept as steps from the sample before, in coarse units, which pack to about 2 KB a round.

const (
	pathStep  = 1.0  // seconds between samples (half that adds 60% more for paths under 1% of the map apart)
	pathXY    = 8.0  // game units per step of x and y (a player is 32 wide)
	pathZ     = 16.0 // and of height
	pathYaw   = 15.0 // degrees per step of view direction
	pathAfter = 3.0  // seconds kept after the round is won
)

// Path is one player's round. P holds four numbers a sample (x, y, z, view direction), each the change since the
// sample before, the first from zero. It ends when the player dies.
type Path struct {
	SteamID string `json:"id"`
	From    int    `json:"from,omitempty"` // first sample, when not there from the start
	P       []int  `json:"p"`
}

// Paths is a round's movement: sample i was taken Step*i seconds after freeze time ended.
type Paths struct {
	Step    float64 `json:"step"`
	XY      float64 `json:"xy"`
	Z       float64 `json:"z"`
	Yaw     float64 `json:"yaw"`
	Players []*Path `json:"players"`
}

// Carry is the bomb changing hands: who holds it from T on, or where it lies.
type Carry struct {
	T   float64 `json:"t"`
	By  string  `json:"by,omitempty"`
	Pos *[3]int `json:"p,omitempty"`
}

type pathState struct {
	path *Path
	last [4]int
	next int // the sample expected next
	done bool
}

// add stores sample i. Samples the demo skipped repeat the one before; a player who died does not come back.
func (s *pathState) add(i int, at [4]int) {
	if s.done || i < s.next {
		return
	}
	if len(s.path.P) == 0 {
		s.path.From = i
	} else {
		for ; s.next < i; s.next++ {
			s.path.P = append(s.path.P, 0, 0, 0, 0)
		}
	}
	turns := int(360 / pathYaw)
	for k := range at {
		d := at[k] - s.last[k]
		if k == 3 { // the short way round
			d = ((d+turns/2)%turns+turns)%turns - turns/2
		}
		s.path.P = append(s.path.P, d)
	}
	s.last, s.next = at, i+1
}

func quantized(v, unit float64) int { return int(math.Round(v / unit)) }

// logPaths takes this frame's sample when one is due. Called every frame of a round.
func (c *Collector) logPaths(playing []*common.Player) {
	if c.cur.FreezeEnd <= 0 || (c.postRound && c.roundT()-c.cur.End > pathAfter) {
		return
	}
	t := c.now() - c.roundStart - c.cur.FreezeEnd
	i := int(t / pathStep)
	if t < 0 || i < c.log.pathNext {
		return
	}
	c.log.pathNext = i + 1
	if c.cur.Paths == nil {
		c.cur.Paths = &Paths{Step: pathStep, XY: pathXY, Z: pathZ, Yaw: pathYaw, Players: []*Path{}}
	}
	for _, pl := range playing {
		if pl.SteamID64 == 0 || sideOf(pl.Team) == "" {
			continue
		}
		s := c.log.paths[pl.SteamID64]
		if !pl.IsAlive() {
			if s != nil {
				s.done = true
			}
			continue
		}
		if s == nil {
			s = &pathState{path: &Path{SteamID: sid(pl), P: []int{}}}
			c.log.paths[pl.SteamID64] = s
			c.cur.Paths.Players = append(c.cur.Paths.Players, s.path)
		}
		pos := pl.Position()
		s.add(i, [4]int{quantized(pos.X, pathXY), quantized(pos.Y, pathXY), quantized(pos.Z, pathZ), quantized(float64(pl.ViewDirectionX()), pathYaw)})
	}
	c.logCarry()
}

// logCarry notes the bomb changing hands, until it is planted.
func (c *Collector) logCarry() {
	if c.cur.Bomb != nil || c.postRound {
		return
	}
	bomb := c.p.GameState().Bomb()
	if bomb == nil {
		return
	}
	by, n := sid(bomb.Carrier), len(c.cur.Carry)
	if n > 0 && c.cur.Carry[n-1].By == by {
		return
	}
	x := Carry{T: c.roundT(), By: by}
	if by == "" {
		pos := vec3(bomb.Position())
		x.Pos = &pos
	}
	c.cur.Carry = append(c.cur.Carry, x)
}
