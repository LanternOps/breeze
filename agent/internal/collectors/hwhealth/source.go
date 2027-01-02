package hwhealth

import "context"

type Availability struct {
	Path      string
	Version   string
	Available bool
	// Refused says why an installed tool is not used. Empty when the tool is
	// available, and when none was found.
	Refused string
	// retry asks for a new detection in the next cycle instead of in an hour.
	retry bool
}

type Result struct {
	Components  []Component
	Complete    bool
	Warnings    []string
	ToolVersion string
}

type Source interface {
	Name() Kind
	Tier() Tier
	Detect(context.Context) Availability
	Collect(context.Context, Availability) (Result, error)
}

type source struct {
	kind    Kind
	tier    Tier
	detect  func(context.Context) Availability
	collect func(context.Context, Availability) (Result, error)
}

func (s *source) Name() Kind                                                { return s.kind }
func (s *source) Tier() Tier                                                { return s.tier }
func (s *source) Detect(c context.Context) Availability                     { return s.detect(c) }
func (s *source) Collect(c context.Context, a Availability) (Result, error) { return s.collect(c, a) }

func unavailableSource(k Kind, t Tier) Source {
	return &source{
		kind: k,
		tier: t,
		detect: func(context.Context) Availability {
			return Availability{}
		},
		collect: func(context.Context, Availability) (Result, error) {
			return Result{}, nil
		},
	}
}
