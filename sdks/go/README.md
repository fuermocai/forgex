# ForgeX Go SDK

This package is a standard-library Go client for ForgeX's local stdio JSONL RPC interface. It starts the CLI as a child process and calls the same Agent runtime; it does not implement another Agent loop.

```go
package main

import (
	"context"
	"fmt"
	"log"

	"github.com/fuermocai/forgex/sdks/go"
)

func main() {
	ctx := context.Background()
	client, err := forgex.NewClient(ctx, forgex.Options{Dir: "."})
	if err != nil {
		log.Fatal(err)
	}
	defer client.Close()

	go func() {
		for message := range client.Events() {
			switch message.Type {
			case "event":
				fmt.Println(string(message.Event))
			case "approval_request":
				// Decode message.Request and call RespondToApproval with the
				// user's decision. Unanswered approvals time out to denial.
				fmt.Println("Approval needed:", string(message.Request))
			}
		}
	}()

	run, err := client.Run(ctx, "Summarize this repository.")
	if err != nil {
		log.Fatal(err)
	}
	fmt.Println(string(run.Result))
}
```

Run `go get github.com/fuermocai/forgex/sdks/go` after ForgeX publishes this module, or import the local package with a `replace` directive while working from this repository. The SDK itself has no third-party dependencies. ForgeX requires Node.js 22.13 or later and a configured model.

`Options` supports a working directory, config file, initial session, permission mode, plan mode, environment overrides, a custom command, and a startup timeout. The default command is `forgex rpc`. The client exposes typed helpers for runs, cancellation, queued input, plan mode, model roles, session operations, messages, metrics, approval replies, plus `Call` for RPC results that need custom decoding. Dynamic Agent events and session records are kept as `json.RawMessage`.

Consume `Events()` while a run is active to handle streamed events and approvals. The stream queues messages while the caller catches up; applications should still read it during long runs. Canceling the context passed to `Run` sends an abort request. `Close` sends `shutdown` and waits for the subprocess to exit.

The RPC interface uses the startup workspace, model, and permissions. Existing Dispatcher policy checks, workspace validation, approvals, audit, cancellation, and sandbox execution remain in effect. `Run` performs a single Agent conversation turn; it does not invoke `forgex run`'s task Harness and quality gates. RPC does not currently register Go-defined tools or expose manual context compaction.

On Windows, Go does not invoke command shell scripts implicitly. If `forgex` resolves only to an npm `.cmd` shim, set `Options.Command` to a directly executable Node command and the ForgeX CLI entry point, for example `[]string{"node", "C:\\path\\to\\forgex\\dist\\main.js", "rpc"}`.
