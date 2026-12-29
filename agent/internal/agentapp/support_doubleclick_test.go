package agentapp

import (
	"slices"
	"testing"

	"github.com/spf13/cobra"
)

// A double-clicked client must reach `support`: cobra ends a program that
// Explorer started while MousetrapHelpText is set (#15802).
func TestPrepareSupportClient(t *testing.T) {
	helpText := cobra.MousetrapHelpText
	if helpText == "" {
		t.Fatal("cobra no longer sets MousetrapHelpText; this guard is not needed")
	}
	t.Cleanup(func() { cobra.MousetrapHelpText = helpText })

	for _, tc := range []struct {
		name string
		argv []string
		want []string // nil: argv is left alone
	}{
		{"double-clicked", []string{"breeze-support-KTM4H7P2X-us.2breeze.app.exe"}, []string{}},
		{"letter case and extra arguments", []string{"Breeze-Support-KTM4H7P2X-us.2breeze.app (1).exe", "--verbose"}, []string{"--verbose"}},
		{"explicit support", []string{"breeze-support.exe", "support", "--service-run"}, nil},
		{"the agent itself", []string{"breeze-agent.exe"}, nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cobra.MousetrapHelpText = helpText
			var ran bool
			var got []string
			root := &cobra.Command{Use: "breeze-agent", SilenceErrors: true, SilenceUsage: true}
			root.AddCommand(&cobra.Command{Use: "support", DisableFlagParsing: true, Run: func(_ *cobra.Command, args []string) {
				ran, got = true, args
			}})

			if prepared := prepareSupportClient(root, tc.argv); prepared != (tc.want != nil) {
				t.Fatalf("prepared = %v, want %v", prepared, tc.want != nil)
			}
			if tc.want == nil {
				if cobra.MousetrapHelpText != helpText {
					t.Error("the Explorer message must stay for every other start")
				}
				return
			}
			if cobra.MousetrapHelpText != "" {
				t.Error("cobra would end the client when Explorer starts it")
			}
			if err := root.Execute(); err != nil || !ran || !slices.Equal(got, tc.want) {
				t.Errorf("support ran = %v with %q, err %v; want it with %q", ran, got, err, tc.want)
			}
		})
	}
}
