# Implementation checkpoints
- [x] T0 Write spec and acceptance criteria
- [x] T1 Repair legacy scaffolding and playbook discovery metadata; isolated init, file and registry assertions passed. Skills are discovered but excluded under current policy; live eligibility belongs to T4.
- [x] T2 Implement durable intake, approvals, LIFO claims and recovery (4 queue tests passed; live coordinator integration remains T4).
- [x] T3 Implement repository bootstrap and scoped role packets (4 setup tests passed; live invocation remains T4).
- [ ] T4 Local coordinator implemented and 3 integration tests passed. Telegram bridge and pinned fixture runner verified locally. Remaining: authorize/package the live plugin, wire a production runner, and prove durable lease/restart behavior.
- [ ] T5 Commit-bound landing gate passed 6 fixture tests. Remaining: wire independent evidence producers and preserve custody through atomic remote-base verification and landing.
- [ ] T6 Current local suite 30/30; full Gateway acceptance and live pilot still pending.
