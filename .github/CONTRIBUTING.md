# Contributing

Thank you for looking. OSN is a small project in a trial, and reports from the air are as
welcome as code.

## Report a problem

Open an [issue](https://github.com/kd9taw/open-spotting-network/issues), or write to
hello@openspotting.org.

- A record that does not match what happened is the most useful thing you can report. Say
  what you did at the radio and what the program recorded.
- For the OSN Companion, give its version, your operating system, and what the strip at
  the bottom of its window says.
- Leave out anything you would not want public: an issue is read by everyone.
- A security problem does not go in an issue. See [SECURITY.md](SECURITY.md).

## Propose a change

Open an issue first if the change is more than a small fix, so we can agree on it before
you spend time.

Pull requests are welcome, and they are read. They are not merged with the button. This
repository is published from a private working repository, as one commit per publication
that replaces the whole tree, so a change merged here would be overwritten by the next
one. A change that is taken is applied by hand in the working repository and arrives here
with the next publication, and the pull request is closed once it has.

Before you send one:

```
npm ci && npx vitest run && npm run typecheck    # server
cargo test --workspace                           # libraries
```

and, if you touched the companion, from `companion/src-tauri`:

```
cargo test && cargo clippy --all-targets -- -D warnings
```

## What a change must keep

- Nothing transmits. Software listens, computes and prompts; an operator keys the radio.
- Nothing is sent before the operator has seen what is sent.
- Location is a four-character locator unless the operator chooses to give six.
- No audio or IQ is stored anywhere.
- Nothing that only one program can use. Every program gets the same terms.
- Anything sent to the live server by hand or by a test uses the callsign `Q0TEST`.

## Your program in the totals

To give your program its own row on the
[Programs page](https://openspotting.org/developers/programs), open a change to
`LISTED_PROGRAMS` in `src/outcomes.ts`. It is a one-line addition.
