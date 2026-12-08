# Local pinned worker fixture

This is an offline host adapter for the private supervisor, not a Gateway plugin, agent backend, or landing path. The runner accepts only operator-provisioned fixed argv. It does not execute prompts, repository scripts, or generated programs. Do not use it for untrusted workers or multi-tenant isolation.

Provision a private (0700) custody root, trusted local Git sources keyed by exact project/repository/branch, and a dedicated trusted Linux root filesystem without secrets, sockets, or submounts. The rootfs needs an empty /workspace directory, regular placeholders at /dev/null and /dev/urandom, and the shell, setpriv, timeout, Git, and their runtime dependencies. The host must support unprivileged user, PID, mount, network, IPC and UTS namespaces and have util-linux unshare/mount and GNU chroot at the configured system paths. There is no fallback when isolation setup fails.

Create the runner first, supply runner.inspect to createLocalCustody, and supply both adapters to createSupervisor. Use custody.prepare(target, revision) for an exact detached checkout (or omit revision for the trusted branch tip). Supervisor reserve transfers the checkout to one claim. Disposal of a prepared but unreserved checkout is a separate custody.discard operation. The worker runs with a read-only rootfs, a private network namespace, capabilities dropped, and only that checkout writable; candidate discovery then runs Git again in a fresh namespace with a read-only checkout. Cancel waits for the exact namespace to terminate within the configured worker deadline under normal kernel operation; it does not interrupt immediately. An ambiguous wait does not establish termination.

Run the fixture as a non-root user from `agent-factory`:

    node --test test/local-worker.test.cjs

The fixture's artifact check is for wiring only. Production still requires authorization and dispatch composition, cleanup for unused prepared checkouts and failed admissions, lease renewal while stopping/verifying, durable restart reconciliation, trusted immutable candidate import before slot deletion (including spec revisions for later implementation), and independent commit-bound evidence. Prompt-driven execution requires a separately authorized, hardened worker service with resource limits; this fixture is not that service. Nothing here enables publication or landing.
