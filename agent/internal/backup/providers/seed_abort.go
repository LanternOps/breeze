package providers

import (
	"context"
	"time"
)

type seedAbortTimeoutKey struct{}

// WithSeedAbortTimeout bounds cleanup after a seed upload is interrupted.
// Canceling the file pass must still leave the provider time to abort.
func WithSeedAbortTimeout(ctx context.Context, reserve time.Duration) context.Context {
	return context.WithValue(ctx, seedAbortTimeoutKey{}, reserve)
}

// SeedAbortTimeout can only shorten the provider's ordinary timeout.
func SeedAbortTimeout(ctx context.Context, fallback time.Duration) time.Duration {
	if reserve, ok := ctx.Value(seedAbortTimeoutKey{}).(time.Duration); ok {
		return min(reserve, fallback)
	}
	return fallback
}
