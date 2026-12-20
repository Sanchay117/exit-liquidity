# Exit Liquidity

**Trade a real pump.fun launch without knowing which coin it is.**

Each round replays the first 15 minutes of a real pump.fun launch, trade by trade, with its name hidden. Up to six players trade the same bonding curve as its real buyers and its real dev. At the bell the coin is unmasked, and you see how many of its real buyers you beat. If the best player finished up, they win 0.02 devnet SOL, paid on Solana seconds later.

- **Play:** not deployed yet (no wallet needed)
- **Check every round yourself, no keys:** `node web/scripts/verify.ts`
- Built for MagicBlock's Solana Blitz v11, on MagicBlock's Private Ephemeral Rollup, VRF and Hydra crank.

## Who it's for

A Solana memecoin trader who buys fresh pump.fun launches. Most of those coins collapse: Solidus Labs found that 98.6% of over 7 million pump.fun tokens fell below $1,000 in liquidity soon after launch ([Solidus Labs, May 2025](https://www.soliduslabs.com/reports/solana-rug-pulls-pump-dumps-crypto-compliance); collapse, not proven fraud).

We measured the buyers themselves. Across 58 launches we recorded live from their first second, **976 of 3,594 real buyers were in profit** when the launch's first 15 minutes ended, about 1 in 4. In 32 of the 58, the dev started selling within 5 seconds of launch. (Measured by us on 19 Dec 2026; the rule is under [How we measure](#how-we-measure), the numbers are in [`web/public/data/stats.json`](web/public/data/stats.json).)

Exit Liquidity puts you in that seat with play money, against the real tape, and tells you afterwards whether you would have been one of the few.

## What happens in a round

1. **Sit down.** A round starts 20 seconds after the first player sits, or as soon as all six seats fill. Everyone starts with 1 SOL of play money.
2. **A random draw picks the launch.** MagicBlock's verifiable random function (VRF) picks one recorded launch that hasn't been played on that table. Its name stays hidden.
3. **The tape plays.** Every real trade from the launch's first 15 minutes, in order, including the dev's. The first 30 seconds play in real time, then 5x until minute 2, then 20x until minute 15: 87 seconds in all, the same clock for every launch.
4. **You trade the same curve.** Your buys and sells move the price for every real buyer after you. Fees are pump.fun's, 1.25% each way.
5. **The bell.** The program publishes the coin's mint and name, when its dev first sold, how many of its real buyers ended in profit, and the sha256 of the tape it replayed. It counts how many real buyers each player beat. The table's results are committed to Solana, and if the best player finished up, the same transaction pays them the prize.

## Why the next trade is sealed

If the coming trades sat in a normal account, anyone could read them off the chain and buy every pump before it happens. So the tape lives in MagicBlock's **Private Ephemeral Rollup**, a validator running inside a hardware enclave, in an account with no readers. Only the game program reads it, and it releases each trade when its moment comes. We upload the tape and seal it. After that our own wallet can't read it either, and the program has no instruction that opens it again.

What came back when we asked for the sealed tape without logging in, with a fresh wallet, and with the house's own wallet (tested on table 1 and test table 9 on 19 Dec 2026 with [`web/scripts/seal-check.ts`](web/scripts/seal-check.ts)):

| Route | Result |
|---|---|
| Read the account (`getAccountInfo`, `getMultipleAccounts`) | Nothing |
| List the game program's accounts (`getProgramAccounts`) | Not listed |
| Simulate a transaction and ask for the account back | Nothing |
| The account's transaction history | None |
| The upload transactions, fetched by signature (tried on table 9) | Hidden |
| Subscribe to the account or the program | No updates |

Anyone can rerun the first two: `cd web && npm ci && node scripts/seal-check.ts 1`.

## One full round, on chain

Round 3 on test table 9, 19 Dec 2026, 07:13 UTC. All six seats were our own test bots, each following a fixed plan ([`web/scripts/swarm.ts`](web/scripts/swarm.ts)):

- The VRF draw picked **Bob** ([coin](https://solscan.io/token/6qJfNcnmAQZNkQNB8q3KGzXteSApPeNgFax61qvkaQL2), [its creation](https://solscan.io/tx/2XdNriwLHAS8SxTLduwdfz7ehHy6d6XpGShpPvZuo6j4T9hHHoRL8EcuouJw4BQVsj7Hmfj3ZvHEx5GFs9v9xvz) on 18 Dec 20:12:52 UTC). Its dev first sold 4 seconds after launch; 104 of its 364 real buyers ended in profit.
- How they finished. Times are seconds into the round:

  | Bot | Buys at | Sells at | Finished | Real buyers beaten |
  |---|---|---|---|---|
  | bot-10s | 0.5 s | 10 s | +52.91% | 361 of 364 |
  | bot-4s | 0.5 s | 4 s | +34.18% | 354 |
  | bot-20s | 2 s | 20 s | +32.84% | 354 |
  | bot-35s | 5 s | 35 s | -4.10% | 234 |
  | bot-28s | 12 s | 28 s | -14.31% | 179 |
  | bot-60s | 30 s | 60 s | -17.62% | 159 |

- The results were committed to Solana devnet and the 0.02 SOL prize was paid in one transaction: [NdxF2upn…](https://explorer.solana.com/tx/NdxF2upnipfJ75DRhpX7Ri7mDSddFqw47dV4Du8ftKZpezvLpAzo5YrRW3gvsi98Sm6p51eKiJhhg8EkbEejYtV?cluster=devnet). Its log reads "paid 20000000 lamports to the winner of round 3". The table above is in the data that transaction committed, and the verify script reads it back.
- The replayed tape's sha256 is `331a02364596…`. The verify script rebuilds that tape from Solana mainnet alone and gets the same hash.

Every round so far is in [`data/rounds.jsonl`](data/rounds.jsonl), rebuilt from its transactions on Solana, and on the site under Proof.

## Check it yourself

[`web/scripts/verify.ts`](web/scripts/verify.ts) needs Node 24, and no keys or login. For every recorded round it:

1. finds the launch's outcome record in [`data/outcomes.sha256`](data/outcomes.sha256), checks its numbers against the unmask, and checks whether its fingerprint was timestamped on devnet before the bell;
2. reads every trade of the launch's first 15 minutes from Solana mainnet and checks that none is missing: each one has to start from the reserves the one before it left, from the coin's creation to its first trade after the window. Then it rebuilds the tape, matches the sha256 published at the bell, and measures every real buyer's return again;
3. puts the results MagicBlock committed to Solana devnet back together from their transactions ([`web/src/chain/commits.ts`](web/src/chain/commits.ts)), and checks the coin, every player's result and the number of real buyers each one beat;
4. reads the prize payment and the winner's balance change in the same transaction.

At the end it replays all of a table's commits in order and checks that the result is the table's account on devnet, byte for byte.

```bash
git clone https://github.com/Sanchay117/exit-liquidity
cd exit-liquidity/web && npm ci && node scripts/verify.ts
```

That checks every round on devnet and rebuilds the latest tape from mainnet. It took 2 minutes for 6 rounds (measured by us on 19 Dec 2026); public servers limit how fast anyone can read. `node scripts/verify.ts 9:3` checks one round in full, and `--all` rebuilds every tape.

## How it uses MagicBlock

| Piece | Its job in the game |
|---|---|
| Private Ephemeral Rollup (TEE) | Holds the sealed tape in an account that no wallet can read, ours included. |
| Ephemeral Rollup | Runs every trade with no fees for players, so six players and the real tape share one curve in real time. |
| VRF | Picks which launch plays, so nobody chooses it, us included. The callback is checked against VRF's signer before it is accepted. If no answer comes within 8 seconds, the draw falls back to the rollup's latest slot hash, and the unmask says so. |
| Hydra crank | Drives each round with nobody clicking: starts the draw when the lobby closes, releases the tape trade by trade, rings the bell and opens the table again. |
| Magic Action | Pays the winner on Solana in the same transaction that commits the round's results. |

The program is [`programs/exit-liquidity/src/lib.rs`](programs/exit-liquidity/src/lib.rs), deployed on devnet as [`ExitbREgs5iv6f8m5RwCDCyWDdfLa33Wo6jd7aEEgoSe`](https://explorer.solana.com/address/ExitbREgs5iv6f8m5RwCDCyWDdfLa33Wo6jd7aEEgoSe?cluster=devnet). Table 1, the main table, is [`6JTXjDiT…`](https://explorer.solana.com/address/6JTXjDiTKuAj1qWGkNNpHf4Ff9WmpKUYfPZgjYBQSUtD?cluster=devnet); test table 9 is [`JCn1E9CU…`](https://explorer.solana.com/address/JCn1E9CUoCM69oCsjomK3gPAymyAf2Eja9oRp3w22jy?cluster=devnet).

## The launches

We record new pump.fun launches live from their first second, every trade with its signature ([`data/scripts/record.mjs`](data/scripts/record.mjs)). A launch makes it into the game only if:

- each trade's price follows from the one before it (the curve's reserves chain with no gaps), so no trade is missing;
- it has at least 80 trades and 10 buyers (50 trades on test table 9);
- it isn't a Mayhem Mode coin: pump.fun's automated Mayhem trader moves the reserves by more than the logged amounts, so those launches can't be replayed on the curve.

Before a launch goes into a table, we measure its outcome and add one salted sha256 of the record to [`data/outcomes.sha256`](data/outcomes.sha256). Then we timestamp the whole list on Solana devnet: a memo carries the sha256 of a snapshot of the list ([`data/stamps.jsonl`](data/stamps.jsonl), [`web/scripts/stamp.ts`](web/scripts/stamp.ts)). When a launch is played, its record (salt included) and its trades' transactions go into [`data/revealed/`](data/revealed), so anyone can hash the record, find it in a snapshot, and see the snapshot was timestamped before the bell. Unplayed launches stay private.

- Table 1's 29 launches were timestamped at 08:21 UTC on 19 Dec 2026, before its first round: [memo 2T1nkE8U…](https://explorer.solana.com/tx/2T1nkE8Uh8V5FFUwcRDeV8aKnwxPJBpcd5mvgkugRawFvs7ypEARdiWzp19NqCLAXZxwT2ZLVJcQ7JnPVwfkayvE?cluster=devnet).
- Table 1's first round drew SCAT and its bell rang at 19:44 UTC that day, 11 hours after the timestamp. The verify script checks that for every round.
- Test table 9's first five rounds were played before we started timestamping, so for those it says the fingerprint came after the bell.

## How we measure

For each launch, over its first 15 minutes (or until it graduated, if sooner):

- a buyer's cost is the SOL that went into the curve plus every fee they paid;
- what they got back is the SOL that came out of the curve minus fees;
- tokens still held at the end are valued at what selling them then would have paid, after fees;
- a real buyer is in profit if what they got back plus what they still held beats what they paid;
- the dev is the wallet that created the coin, and its fee wallet if different;
- wallets that sold more tokens than they bought (they got them elsewhere) are left out.

The code is [`data/scripts/outcomes.mjs`](data/scripts/outcomes.mjs).

## Limits

- **It runs on devnet.** The game runs on Solana devnet and MagicBlock's devnet rollup. The prize is devnet SOL, which has no market value. Only the replayed trades come from mainnet.
- **You trust us not to play.** We recorded the tapes and keep our copies, so we could recognize a launch once it starts. Rounds we played ourselves are marked "our own test", and the prize pool is ours.
- **We can upgrade the program.** We hold its upgrade key on devnet, so a new version could change the rules. Upgrades show in the program's history on Solana.
- **The seal stops reading ahead, not recognition.** A round's trades are public as they play, and they really happened. Someone who keeps their own index of recent pump.fun launches could match the first few to a coin and know the rest.
- **We worked out MagicBlock's commit format ourselves.** The verify script reads it from our own transactions, not from documentation. If MagicBlock changes it, that check stops working until we update it.
- **Small tables.** Each launch plays once per table, and a table seats six.
- **Our own tests are labelled.** Rounds marked "our own test" were played by our scripts or our own browser, not by outside players.
- **Not audited.** The program hasn't had a security review.

## Code

```
programs/exit-liquidity/   the Anchor program (one file, plus the curve math)
data/scripts/              record launches, measure outcomes, build sealed tapes
web/                       the site (Vite + TypeScript) and house tools
web/scripts/verify.ts      the keyless check
web/scripts/rounds.ts      rebuilds every round's record from Solana
```

Run the site locally:

```bash
cd web && npm ci && npm run dev
```
