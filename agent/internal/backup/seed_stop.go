package backup

import "context"

type seedStopKey struct{}

// WithSeedStop lets the helper request a checkpoint while the command and
// storage session stay live. Only an accepted seed run installs a handler.
func WithSeedStop(ctx context.Context, register func(request func()) func()) context.Context {
	return context.WithValue(ctx, seedStopKey{}, register)
}

func registerSeedStop(ctx context.Context, request func()) func() {
	if register, ok := ctx.Value(seedStopKey{}).(func(func()) func()); ok {
		return register(request)
	}
	return func() {}
}
