//! Exit Liquidity: every round replays a real pump.fun launch, trade by trade,
//! inside a MagicBlock Private Ephemeral Rollup. Players trade the same bonding
//! curve as the launch's real buyers and its real dev. The upcoming trades sit
//! in a private account that nobody can read, so nobody can read ahead.
//!
//! Accounts
//! - `Table` (delegated, public): status, curve, recent fills, seats, results.
//! - `Seat` x6 (delegated, private to the player sitting in it until the bell).
//! - Vault (ER-only ephemeral account, private, no readers once sealed): every
//!   launch's tape. It is never committed, so it never reaches Solana.

use anchor_lang::prelude::*;
use anchor_lang::solana_program::program::invoke_signed;
use anchor_lang::Discriminator;
use bytemuck::Zeroable;
use ephemeral_rollups_sdk::access_control::instructions::{
    CreateEphemeralPermissionCpi, UpdateEphemeralPermissionCpi,
};
use ephemeral_rollups_sdk::access_control::structs::{
    EphemeralMembersArgs, EphemeralPermission, Member, TX_BALANCES_FLAG, TX_LOGS_FLAG,
    TX_MESSAGE_FLAG,
};
use ephemeral_rollups_sdk::anchor::{action, delegate, ephemeral, vrf};
use ephemeral_rollups_sdk::consts::{
    EPHEMERAL_VAULT_ID, MAGIC_CONTEXT_ID, MAGIC_PROGRAM_ID, PERMISSION_PROGRAM_ID,
};
use ephemeral_rollups_sdk::cpi::DelegateConfig;
use ephemeral_rollups_sdk::ephem::{CallHandler, FoldableIntentBuilder, MagicIntentBundleBuilder};
use ephemeral_rollups_sdk::{ActionArgs, ShortAccountMeta};
use ephemeral_rollups_sdk::crank::hydra::{
    ephemeral as hydra_cpi, find_ephemeral_crank_pda, CreateArgs,
};
use ephemeral_rollups_sdk::ephemeral_accounts::{rent as eph_rent, EphemeralAccount};
use ephemeral_rollups_sdk::vrf::{
    self,
    consts::program_identity_pubkey,
    instructions::{create_request_randomness_ix_const, RequestRandomnessParams},
    types::SerializableAccountMeta,
};
use hydra_api::instruction::{SchedMeta, ScheduledIx};
use hydra_api::state::{crank_account_size, region_len_for};

pub mod curve;

declare_id!("ExitbREgs5iv6f8m5RwCDCyWDdfLa33Wo6jd7aEEgoSe");

const PROGRAM_IDENTITY: Pubkey = program_identity_pubkey(&crate::ID);
const PROGRAM_IDENTITY_BUMP: u8 = vrf::consts::program_identity_pda(&crate::ID).1;
/// The scoped identity the VRF program signs our callbacks with (computed at
/// compile time; the SDK macro derives it at runtime and burns ~197k CU).
const VRF_CALLBACK_IDENTITY: Pubkey =
    Pubkey::new_from_array(vrf::consts::scoped_vrf_identity_const(&crate::ID).0);

pub const TABLE_SEED: &[u8] = b"table";
pub const SEAT_SEED: &[u8] = b"seat";
pub const VAULT_SEED: &[u8] = b"vault";
pub const PRIZE_SEED: &[u8] = b"prize";

/// `ActionArgs::new` uses escrow index 255.
pub const ACTION_ESCROW_INDEX: u8 = 255;
/// Lamports the table keeps on the rollup before it pays for a commit.
pub const COMMIT_RESERVE: u64 = 5_000_000;
/// Smallest payout worth sending (a new wallet must end up rent-exempt).
pub const MIN_PAYOUT: u64 = 1_000_000;

pub const SEATS: usize = 6;
pub const FILLS: usize = 48;
pub const SLOT_MS: u64 = 10;
pub const MAX_APPLY: u32 = 200;
/// Solana lets one instruction grow an account by at most this many bytes.
pub const MAX_GROW: u32 = 10_240;
pub const NO_SEAT: u8 = u8::MAX;
/// `Table::sealed` of a table that was closed for good.
pub const RETIRED: u8 = 2;
pub const NONE16: u16 = u16::MAX;

pub const IDLE: u8 = 0;
pub const LOBBY: u8 = 1;
pub const DRAWING: u8 = 2;
pub const LIVE: u8 = 3;
pub const REVEAL: u8 = 4;

/// Fill flags (also used in vault trade records).
pub const F_BUY: u8 = 1;
pub const F_DEV: u8 = 2;
pub const F_PLAYER: u8 = 4;
pub const F_GRAD: u8 = 8;
pub const WHO_PLAYER: u16 = u16::MAX;

/// Reveal flags.
pub const R_GRADUATED: u8 = 1;
pub const R_VRF: u8 = 2;
pub const R_FALLBACK: u8 = 4;

// Vault layout (raw bytes).
pub const VAULT_MAGIC: [u8; 8] = *b"EXLQVLT1";
pub const VH: usize = 64;
pub const DIR: usize = 160;
pub const TR: usize = 12;
const V_N: usize = 8; // u16 launches
const V_SEALED: usize = 10; // u8
const V_CUR: usize = 12; // u16 current launch slot
const V_CURSOR: usize = 16; // u32 next trade index

/// Directory flags.
pub const D_GRADUATED: u32 = 1;
pub const D_PLAYED: u32 = 1 << 31;
/// No dev sell inside the window.
pub const NEVER: u16 = u16::MAX;

#[ephemeral]
#[program]
pub mod exit_liquidity {
    use super::*;

    // ─────────────────────────── base layer (house) ───────────────────────────

    /// Create a table. `sponsor_lamports` funds what the table pays for on the
    /// rollup: the vault's ephemeral rent, permissions and the crank.
    pub fn init_table(ctx: Context<InitTable>, id: u8, cfg: TableConfig, sponsor_lamports: u64) -> Result<()> {
        if sponsor_lamports > 0 {
            anchor_lang::system_program::transfer(
                CpiContext::new(
                    ctx.accounts.system_program.key(),
                    anchor_lang::system_program::Transfer {
                        from: ctx.accounts.authority.to_account_info(),
                        to: ctx.accounts.table.to_account_info(),
                    },
                ),
                sponsor_lamports,
            )?;
        }
        let mut t = ctx.accounts.table.load_init()?;
        t.authority = ctx.accounts.authority.key();
        t.bump = ctx.bumps.table;
        t.id = id;
        t.status = IDLE;
        t.winner = NO_SEAT;
        t.reveal_catalog = NONE16;
        apply_config(&mut t, &cfg)?;
        Ok(())
    }

    /// Create seat `index` of a table, funded for its rollup permission.
    pub fn init_seat(ctx: Context<InitSeat>, index: u8) -> Result<()> {
        require!((index as usize) < SEATS, ExitError::BadSeat);
        anchor_lang::system_program::transfer(
            CpiContext::new(
                ctx.accounts.system_program.key(),
                anchor_lang::system_program::Transfer {
                    from: ctx.accounts.authority.to_account_info(),
                    to: ctx.accounts.seat.to_account_info(),
                },
            ),
            2 * eph_rent(EphemeralPermission::size_of(1) as u32),
        )?;
        let s = &mut ctx.accounts.seat;
        s.table = ctx.accounts.table.key();
        s.index = index;
        s.bump = ctx.bumps.seat;
        Ok(())
    }

    /// Hand the table to the rollup validator passed as the first remaining account.
    pub fn delegate_table(ctx: Context<DelegateTable>, id: u8) -> Result<()> {
        ctx.accounts.delegate_pda(
            &ctx.accounts.payer,
            &[TABLE_SEED, &[id]],
            DelegateConfig {
                validator: ctx.remaining_accounts.first().map(|a| a.key()),
                ..Default::default()
            },
        )?;
        Ok(())
    }

    /// Hand seat `index` to the rollup validator passed as the first remaining account.
    pub fn delegate_seat(ctx: Context<DelegateSeat>, index: u8) -> Result<()> {
        let table = ctx.accounts.table.key();
        ctx.accounts.delegate_pda(
            &ctx.accounts.payer,
            &[SEAT_SEED, table.as_ref(), &[index]],
            DelegateConfig {
                validator: ctx.remaining_accounts.first().map(|a| a.key()),
                ..Default::default()
            },
        )?;
        Ok(())
    }

    /// Create the table's prize account on Solana and put `amount` lamports in it.
    /// Anyone can top it up later with a plain SOL transfer.
    pub fn init_prize(ctx: Context<InitPrize>, id: u8, amount: u64) -> Result<()> {
        let _ = id;
        let p = &mut ctx.accounts.prize;
        p.table = ctx.accounts.table.key();
        p.bump = ctx.bumps.prize;
        if amount > 0 {
            anchor_lang::system_program::transfer(
                CpiContext::new(
                    ctx.accounts.system_program.key(),
                    anchor_lang::system_program::Transfer {
                        from: ctx.accounts.authority.to_account_info(),
                        to: ctx.accounts.prize.to_account_info(),
                    },
                ),
                amount,
            )?;
        }
        Ok(())
    }

    /// Runs on Solana right after a round's results are committed: a Magic
    /// Action the crank schedules. Only the delegation program can sign for the
    /// escrow account, so this path proves the call came from our own commit.
    pub fn pay_winner(ctx: Context<PayWinner>, round: u64, seat: u8) -> Result<()> {
        let want = ephemeral_rollups_sdk::pda::ephemeral_balance_pda_from_payer(
            &ephemeral_rollups_sdk::compat::Pubkey::new_from_array(ctx.accounts.escrow_auth.key().to_bytes()),
            ACTION_ESCROW_INDEX,
        );
        require_keys_eq!(ctx.accounts.escrow.key(), Pubkey::new_from_array(want.to_bytes()), ExitError::NotAction);
        pay_out(&mut ctx.accounts.prize, &ctx.accounts.winner, &ctx.accounts.table, round, seat)
    }

    /// The same payout, sent by anyone. Magic Actions are not atomic with the
    /// commit, so if the action ever fails the winner (or anyone) can still
    /// collect. It can only pay the wallet the committed table names, once.
    pub fn claim_prize(ctx: Context<ClaimPrize>, round: u64, seat: u8) -> Result<()> {
        pay_out(&mut ctx.accounts.prize, &ctx.accounts.winner, &ctx.accounts.table, round, seat)
    }

    // ───────────────────────── rollup: house setup ─────────────────────────

    pub fn configure(ctx: Context<HouseTable>, cfg: TableConfig) -> Result<()> {
        let mut t = ctx.accounts.table.load_mut()?;
        apply_config(&mut t, &cfg)
    }

    /// Close a table for good. Nobody can sit down again, so the launches it never
    /// played stay sealed and can go to another table.
    pub fn retire(ctx: Context<HouseTable>) -> Result<()> {
        let mut t = ctx.accounts.table.load_mut()?;
        require!(t.sealed == 1, ExitError::NotReady);
        require!(t.status == IDLE, ExitError::RoundRunning);
        t.sealed = RETIRED;
        msg!("table retired with {} of {} launches played", t.played, t.n_launches);
        Ok(())
    }

    /// Public permission for the table: anyone with a rollup token can read it.
    pub fn table_permission(ctx: Context<TablePermission>) -> Result<()> {
        if ctx.accounts.permission.lamports() > 0 {
            return Ok(());
        }
        let (id, bump) = {
            let t = ctx.accounts.table.load()?;
            (t.id, t.bump)
        };
        let table_info = ctx.accounts.table.to_account_info();
        CreateEphemeralPermissionCpi {
            payer: table_info.clone(),
            permissioned_account: table_info,
            permission: ctx.accounts.permission.to_account_info(),
            vault: ctx.accounts.ephemeral_vault.to_account_info(),
            magic_program: ctx.accounts.magic_program.to_account_info(),
            permission_program: ctx.accounts.permission_program.to_account_info(),
            args: EphemeralMembersArgs { is_private: false, members: vec![] },
        }
        .invoke_signed(&[&[TABLE_SEED, &[id], &[bump]]])?;
        Ok(())
    }

    /// Permission for a seat, public until a player sits down.
    pub fn seat_permission(ctx: Context<SeatPermission>, index: u8) -> Result<()> {
        if ctx.accounts.permission.lamports() > 0 {
            return Ok(());
        }
        let table = ctx.accounts.table.key();
        let seat_info = ctx.accounts.seat.to_account_info();
        CreateEphemeralPermissionCpi {
            payer: seat_info.clone(),
            permissioned_account: seat_info,
            permission: ctx.accounts.permission.to_account_info(),
            vault: ctx.accounts.ephemeral_vault.to_account_info(),
            magic_program: ctx.accounts.magic_program.to_account_info(),
            permission_program: ctx.accounts.permission_program.to_account_info(),
            args: EphemeralMembersArgs { is_private: false, members: vec![] },
        }
        .invoke_signed(&[&[SEAT_SEED, table.as_ref(), &[index], &[ctx.accounts.seat.bump]]])?;
        Ok(())
    }

    /// Create the vault inside the rollup (it never exists on Solana) and make
    /// it private at once, readable by the house only while the tapes load.
    pub fn create_vault(ctx: Context<CreateVault>, size: u32) -> Result<()> {
        let (id, bump) = {
            let t = ctx.accounts.table.load()?;
            require!(t.sealed == 0, ExitError::Sealed);
            (t.id, t.bump)
        };
        let table_key = ctx.accounts.table.key();
        let vault_bump = ctx.bumps.vault;
        let table_info = ctx.accounts.table.to_account_info();
        let vault_info = ctx.accounts.vault.to_account_info();
        let eph_vault = ctx.accounts.ephemeral_vault.to_account_info();
        let table_seeds: &[&[u8]] = &[TABLE_SEED, &[id], &[bump]];
        let vault_seeds: &[&[u8]] = &[VAULT_SEED, table_key.as_ref(), &[vault_bump]];
        let signers = [table_seeds, vault_seeds];
        if vault_info.data_len() == 0 {
            EphemeralAccount::new(&table_info, &vault_info, &eph_vault)
                .with_signer_seeds(&signers)
                .create(size.min(MAX_GROW))?;
        }
        if ctx.accounts.permission.lamports() == 0 {
            CreateEphemeralPermissionCpi {
                payer: table_info.clone(),
                permissioned_account: vault_info.clone(),
                permission: ctx.accounts.permission.to_account_info(),
                vault: eph_vault.clone(),
                magic_program: ctx.accounts.magic_program.to_account_info(),
                permission_program: ctx.accounts.permission_program.to_account_info(),
                args: EphemeralMembersArgs {
                    is_private: true,
                    members: vec![reader(ctx.accounts.authority.key())],
                },
            }
            .invoke_signed(&signers)?;
        }
        let mut t = ctx.accounts.table.load_mut()?;
        t.vault = vault_info.key();
        Ok(())
    }

    /// Write tape bytes into the vault (house only, before it is sealed).
    /// Grow the vault towards `size`, at most MAX_GROW bytes per call. Send it as
    /// many times as needed (several fit in one transaction) before writing.
    pub fn grow_vault(ctx: Context<CreateVault>, size: u32) -> Result<()> {
        let (id, bump) = {
            let t = ctx.accounts.table.load()?;
            require!(t.sealed == 0, ExitError::Sealed);
            (t.id, t.bump)
        };
        let table_key = ctx.accounts.table.key();
        let table_info = ctx.accounts.table.to_account_info();
        let vault_info = ctx.accounts.vault.to_account_info();
        let eph_vault = ctx.accounts.ephemeral_vault.to_account_info();
        let now = vault_info.data_len() as u32;
        require!(now > 0, ExitError::BadVault);
        if now >= size {
            return Ok(());
        }
        let table_seeds: &[&[u8]] = &[TABLE_SEED, &[id], &[bump]];
        let vault_seeds: &[&[u8]] = &[VAULT_SEED, table_key.as_ref(), &[ctx.bumps.vault]];
        EphemeralAccount::new(&table_info, &vault_info, &eph_vault)
            .with_signer_seeds(&[table_seeds, vault_seeds])
            .resize(size.min(now + MAX_GROW))?;
        Ok(())
    }

    pub fn write_vault(ctx: Context<HouseVault>, offset: u32, data: Vec<u8>) -> Result<()> {
        require!(ctx.accounts.table.load()?.sealed == 0, ExitError::Sealed);
        let info = ctx.accounts.vault.to_account_info();
        let mut v = info.try_borrow_mut_data()?;
        let start = offset as usize;
        let end = start.checked_add(data.len()).ok_or(ExitError::BadVault)?;
        require!(end <= v.len(), ExitError::BadVault);
        v[start..end].copy_from_slice(&data);
        Ok(())
    }

    /// Lock the vault: from now on nobody can read it, the house included.
    /// Only this program, running a round, can use what is inside.
    pub fn seal(ctx: Context<SealVault>) -> Result<()> {
        let (id, bump) = {
            let t = ctx.accounts.table.load()?;
            require!(t.sealed == 0, ExitError::Sealed);
            (t.id, t.bump)
        };
        let n = {
            let info = ctx.accounts.vault.to_account_info();
            let mut v = info.try_borrow_mut_data()?;
            require!(v.len() >= VH && v[..8] == VAULT_MAGIC, ExitError::BadVault);
            let n = rd_u16(&v, V_N);
            require!(n > 0 && v.len() >= VH + n as usize * DIR, ExitError::BadVault);
            for i in 0..n as usize {
                let d = dir(&v, i);
                let last = d.offset as usize + d.count as usize * TR;
                let rets = d.ret_offset as usize + d.ret_count as usize * 4;
                require!(
                    d.count > 0 && last <= v.len() && rets <= v.len() && d.x0 > 0 && d.y0 > 0 && d.flags & D_PLAYED == 0,
                    ExitError::BadVault
                );
            }
            v[V_SEALED] = 1;
            wr_u16(&mut v, V_CUR, NONE16);
            n
        };
        let table_key = ctx.accounts.table.key();
        let vault_info = ctx.accounts.vault.to_account_info();
        let table_info = ctx.accounts.table.to_account_info();
        let table_seeds: &[&[u8]] = &[TABLE_SEED, &[id], &[bump]];
        let vault_seeds: &[&[u8]] = &[VAULT_SEED, table_key.as_ref(), &[ctx.bumps.vault]];
        UpdateEphemeralPermissionCpi {
            payer: table_info,
            permissioned_account: vault_info.clone(),
            permission: ctx.accounts.permission.to_account_info(),
            vault: ctx.accounts.ephemeral_vault.to_account_info(),
            magic_program: ctx.accounts.magic_program.to_account_info(),
            permission_program: ctx.accounts.permission_program.to_account_info(),
            authority: vault_info,
            authority_is_signer: false,
            args: EphemeralMembersArgs { is_private: true, members: vec![] },
        }
        .invoke_signed(&[table_seeds, vault_seeds])?;
        let mut t = ctx.accounts.table.load_mut()?;
        t.sealed = 1;
        t.n_launches = n;
        msg!("vault sealed with {} launches", n);
        Ok(())
    }

    /// Schedule the Hydra crank that drives the table every `interval_slots`.
    pub fn schedule_crank(ctx: Context<ScheduleCrank>, interval_slots: u64, seed: [u8; 32]) -> Result<()> {
        let (id, bump) = {
            let t = ctx.accounts.table.load()?;
            (t.id, t.bump)
        };
        let table_key = ctx.accounts.table.key();
        let (expected, _) = find_ephemeral_crank_pda(&table_key.to_bytes(), &seed);
        require_keys_eq!(
            ctx.accounts.crank.key(),
            Pubkey::new_from_array(expected.to_bytes()),
            ExitError::BadCrank
        );
        let metas = crank_metas(&table_key, &ctx.accounts.magic_fee_vault.key());
        let data = anchor_lang::InstructionData::data(&instruction::Crank {});
        let need = eph_rent(crank_account_size(region_len_for(metas.len(), data.len())) as u32);
        require!(ctx.accounts.table.to_account_info().lamports() > need, ExitError::NeedsFunds);
        hydra_cpi::create(
            &ctx.accounts.table.to_account_info(),
            &ctx.accounts.crank.to_account_info(),
            &ctx.accounts.ephemeral_vault.to_account_info(),
            &ctx.accounts.magic_program.to_account_info(),
            &CreateArgs {
                seed,
                authority: ctx.accounts.authority.key().to_bytes(),
                start_slot: Clock::get()?.slot + interval_slots,
                interval_slots,
                remaining: 0,
                priority_tip: 0,
                cu_limit: 1_400_000,
                scheduled: &[ScheduledIx { program_id: crate::ID.to_bytes(), metas: &metas, data: &data }],
            },
            &[&[TABLE_SEED, &[id], &[bump]]],
        )?;
        let mut t = ctx.accounts.table.load_mut()?;
        t.crank = ctx.accounts.crank.key();
        t.fee_vault = ctx.accounts.magic_fee_vault.key();
        Ok(())
    }

    // ───────────────────────── rollup: players ─────────────────────────

    /// Sit down at seat `index` for the next round. The seat turns private:
    /// only this player can read it until the bell.
    pub fn join(ctx: Context<Join>, index: u8, name: [u8; 12]) -> Result<()> {
        let player = ctx.accounts.player.key();
        let clock = Clock::get()?;
        let i = index as usize;
        require!(i < SEATS, ExitError::BadSeat);
        {
            let mut t = ctx.accounts.table.load_mut()?;
            require!(t.sealed == 1, ExitError::NotReady);
            require!(t.status == IDLE || t.status == LOBBY, ExitError::RoundRunning);
            for (k, s) in t.seats.iter().enumerate() {
                if s.occupied == 1 && s.player == player {
                    return if k == i { Ok(()) } else { err!(ExitError::AlreadySeated) };
                }
            }
            require!(t.seats[i].occupied == 0, ExitError::SeatTaken);
            if t.status == IDLE {
                require!(t.played < t.n_launches, ExitError::NoLaunchesLeft);
                t.status = LOBBY;
                t.round += 1;
                t.phase_slot = clock.slot;
                t.phase_ts = clock.unix_timestamp;
            }
            let round = t.round;
            let seat = &mut t.seats[i];
            *seat = SeatInfo::zeroed();
            seat.player = player;
            seat.name = name;
            seat.occupied = 1;
            seat.round = round;
            seat.rank = NO_SEAT;
            let cash = t.start_cash;
            let s = &mut ctx.accounts.seat;
            s.player = player;
            s.round = round;
            s.cash = cash;
            s.tokens = 0;
            s.spent = 0;
            s.got = 0;
            s.trades = 0;
        }
        let table = ctx.accounts.table.key();
        let seat_info = ctx.accounts.seat.to_account_info();
        UpdateEphemeralPermissionCpi {
            payer: seat_info.clone(),
            permissioned_account: seat_info.clone(),
            permission: ctx.accounts.permission.to_account_info(),
            vault: ctx.accounts.ephemeral_vault.to_account_info(),
            magic_program: ctx.accounts.magic_program.to_account_info(),
            permission_program: ctx.accounts.permission_program.to_account_info(),
            authority: seat_info,
            authority_is_signer: false,
            args: EphemeralMembersArgs { is_private: true, members: vec![reader(player)] },
        }
        .invoke_signed(&[&[SEAT_SEED, table.as_ref(), &[index], &[ctx.accounts.seat.bump]]])?;
        Ok(())
    }

    /// Buy with `lamports` of play SOL (fee included).
    pub fn buy(ctx: Context<Trade>, lamports: u64) -> Result<()> {
        let clock = Clock::get()?;
        let mut t = ctx.accounts.table.load_mut()?;
        let vinfo = ctx.accounts.vault.to_account_info();
        let mut v = vinfo.try_borrow_mut_data()?;
        advance(&mut t, &mut v, &clock)?;
        let s = &mut ctx.accounts.seat;
        check_can_trade(&t, s)?;
        require!(lamports >= 1_000_000 && lamports <= s.cash, ExitError::BadAmount);
        let fee = lamports * t.fee_bps as u64 / 10_000;
        let (mut x, mut y) = (t.x, t.y);
        let out = curve::buy(&mut x, &mut y, lamports - fee);
        require!(out > 0, ExitError::BadAmount);
        t.x = x;
        t.y = y;
        s.cash -= lamports;
        s.tokens += out;
        s.spent += lamports;
        s.trades += 1;
        t.player_trades += 1;
        let ms = t.elapsed_ms;
        push_fill(&mut t, Fill::new(ms, WHO_PLAYER, F_BUY | F_PLAYER, lamports - fee, out));
        Ok(())
    }

    /// Sell `tokens` raw tokens (u64::MAX sells the whole bag).
    pub fn sell(ctx: Context<Trade>, tokens: u64) -> Result<()> {
        let clock = Clock::get()?;
        let mut t = ctx.accounts.table.load_mut()?;
        let vinfo = ctx.accounts.vault.to_account_info();
        let mut v = vinfo.try_borrow_mut_data()?;
        advance(&mut t, &mut v, &clock)?;
        let s = &mut ctx.accounts.seat;
        check_can_trade(&t, s)?;
        let amount = tokens.min(s.tokens);
        require!(amount > 0, ExitError::BadAmount);
        let (mut x, mut y) = (t.x, t.y);
        let gross = curve::sell(&mut x, &mut y, amount);
        let fee = gross * t.fee_bps as u64 / 10_000;
        t.x = x;
        t.y = y;
        s.tokens -= amount;
        s.cash += gross - fee;
        s.got += gross - fee;
        s.trades += 1;
        t.player_trades += 1;
        let ms = t.elapsed_ms;
        push_fill(&mut t, Fill::new(ms, WHO_PLAYER, F_PLAYER, gross, amount));
        Ok(())
    }

    /// Drive the table: lobby countdown, the draw, the replay, the bell and the
    /// reveal. Anyone may call it; the Hydra crank calls it every few slots.
    pub fn crank<'info>(ctx: Context<'info, Crank<'info>>) -> Result<()> {
        let clock = Clock::get()?;
        let table_key = ctx.accounts.table.key();
        let status = ctx.accounts.table.load()?.status;
        match status {
            LOBBY => {
                let ready = {
                    let t = ctx.accounts.table.load()?;
                    let full = t.seats.iter().all(|s| s.occupied == 1);
                    full || phase_ms(&t, &clock) >= t.lobby_ms
                };
                if ready {
                    request_draw(&ctx, &clock)?;
                }
            }
            DRAWING => {
                let timed_out = {
                    let t = ctx.accounts.table.load()?;
                    phase_ms(&t, &clock) >= t.draw_timeout_ms
                };
                if timed_out {
                    // The VRF answer did not come in time: draw from the
                    // rollup's latest slot hash instead, and say so.
                    let seed = slot_hash_seed(&ctx.accounts.slot_hashes)?;
                    let mut t = ctx.accounts.table.load_mut()?;
                    let vinfo = ctx.accounts.vault.to_account_info();
                    let mut v = vinfo.try_borrow_mut_data()?;
                    start_live(&mut t, &mut v, &clock, seed, R_FALLBACK)?;
                }
            }
            LIVE => {
                let ended = {
                    let mut t = ctx.accounts.table.load_mut()?;
                    let vinfo = ctx.accounts.vault.to_account_info();
                    let mut v = vinfo.try_borrow_mut_data()?;
                    advance(&mut t, &mut v, &clock)?
                };
                if ended {
                    finish(&ctx, &table_key, &clock)?;
                }
            }
            REVEAL => {
                let mut t = ctx.accounts.table.load_mut()?;
                if phase_ms(&t, &clock) >= t.reveal_ms {
                    for s in t.seats.iter_mut() {
                        *s = SeatInfo::zeroed();
                        s.rank = NO_SEAT;
                    }
                    t.status = IDLE;
                    t.phase_slot = clock.slot;
                    t.phase_ts = clock.unix_timestamp;
                }
            }
            _ => {}
        }
        Ok(())
    }

    /// VRF callback: pick the launch for this round and start the replay.
    pub fn on_draw(ctx: Context<OnDraw>, randomness: [u8; 32], nonce: u64) -> Result<()> {
        let clock = Clock::get()?;
        let mut t = ctx.accounts.table.load_mut()?;
        if t.status != DRAWING || t.draw_pending == 0 || nonce != t.vrf_nonce {
            msg!("stale draw {}", nonce);
            return Ok(());
        }
        let vinfo = ctx.accounts.vault.to_account_info();
        let mut v = vinfo.try_borrow_mut_data()?;
        start_live(&mut t, &mut v, &clock, randomness, R_VRF)
    }
}

// ───────────────────────────── game logic ─────────────────────────────

/// Pay a round's winner from the prize account on Solana. Reads the table as
/// last committed from the rollup, so the winner is whoever the rollup says.
fn pay_out<'info>(
    prize: &mut Account<'info, Prize>,
    winner: &UncheckedAccount<'info>,
    table: &UncheckedAccount<'info>,
    round: u64,
    seat: u8,
) -> Result<()> {
    let t: Table = {
        let data = table.try_borrow_data()?;
        let size = std::mem::size_of::<Table>();
        require!(data.len() >= 8 + size && data[..8] == *Table::DISCRIMINATOR, ExitError::BadTable);
        bytemuck::pod_read_unaligned(&data[8..8 + size])
    };
    let (expected, _) = Pubkey::find_program_address(&[TABLE_SEED, &[t.id]], &crate::ID);
    require_keys_eq!(expected, table.key(), ExitError::BadTable);
    require_keys_eq!(prize.table, table.key(), ExitError::BadTable);
    require!(t.round == round && t.winner == seat && (seat as usize) < SEATS, ExitError::NoWinner);
    require_keys_eq!(t.seats[seat as usize].player, winner.key(), ExitError::NoWinner);
    require!(round > prize.last_round, ExitError::AlreadyPaid);

    let prize_info = prize.to_account_info();
    let keep = Rent::get()?.minimum_balance(prize_info.data_len());
    let pay = t.prize.min(prize_info.lamports().saturating_sub(keep));
    if pay < MIN_PAYOUT {
        msg!("prize pool is empty, round {} not paid", round);
        return Ok(());
    }
    prize.last_round = round;
    prize.rounds_paid += 1;
    prize.paid_total += pay;
    **prize_info.try_borrow_mut_lamports()? -= pay;
    **winner.to_account_info().try_borrow_mut_lamports()? += pay;
    msg!("paid {} lamports to the winner of round {}", pay, round);
    Ok(())
}

fn reader(pubkey: Pubkey) -> Member {
    Member { flags: TX_LOGS_FLAG | TX_BALANCES_FLAG | TX_MESSAGE_FLAG, pubkey }
}

fn apply_config(t: &mut Table, c: &TableConfig) -> Result<()> {
    require!(c.speed > 0 && c.start_cash > 0 && c.fee_bps <= 1_000, ExitError::BadConfig);
    t.lobby_ms = c.lobby_ms;
    t.live_ms = c.live_ms;
    t.reveal_ms = c.reveal_ms;
    t.draw_timeout_ms = c.draw_timeout_ms;
    t.speed = c.speed;
    t.fee_bps = c.fee_bps;
    t.start_cash = c.start_cash;
    t.prize = c.prize;
    Ok(())
}

/// Milliseconds since the current phase began: rollup slots (about 10 ms),
/// kept within a second of the rollup's own clock.
fn phase_ms(t: &Table, c: &Clock) -> u32 {
    let by_slot = c.slot.saturating_sub(t.phase_slot).saturating_mul(SLOT_MS);
    let dt = (c.unix_timestamp - t.phase_ts).max(0) as u64;
    let lo = dt.saturating_sub(1) * 1000;
    let hi = (dt + 1) * 1000;
    by_slot.clamp(lo, hi).min(u32::MAX as u64) as u32
}

fn check_can_trade(t: &Table, s: &Seat) -> Result<()> {
    require!(t.status == LIVE, ExitError::MarketClosed);
    require!(t.elapsed_ms < t.end_ms, ExitError::MarketClosed);
    require!(s.round == t.round, ExitError::NotInRound);
    Ok(())
}

fn push_fill(t: &mut Table, f: Fill) {
    let i = (t.fill_seq % FILLS as u64) as usize;
    let mut f = f;
    f.x_after = t.x;
    f.y_after = t.y;
    t.fills[i] = f;
    t.fill_seq += 1;
}

/// Apply every real trade whose time has come. Returns true when the round is over.
fn advance(t: &mut Table, v: &mut [u8], clock: &Clock) -> Result<bool> {
    if t.status != LIVE {
        return Ok(false);
    }
    let now = phase_ms(t, clock).min(t.end_ms);
    let cur = rd_u16(v, V_CUR);
    require!(cur != NONE16, ExitError::BadVault);
    let d = dir(v, cur as usize);
    let mut cursor = rd_u32(v, V_CURSOR);
    let speed = t.speed.max(1) as u32;
    let mut applied = 0u32;
    let mut graduated = false;
    let mut last_at = t.elapsed_ms;
    while cursor < d.count && applied < MAX_APPLY {
        let r = trade(v, d.offset as usize + cursor as usize * TR);
        let at = r.t_ms / speed;
        if at > now {
            break;
        }
        last_at = at;
        let (mut x, mut y) = (t.x, t.y);
        let (sol, tokens) = if r.flags & F_BUY != 0 {
            let sol = r.amt as u64 * 1_000;
            (sol, curve::buy(&mut x, &mut y, sol))
        } else {
            let tokens = r.amt as u64 * 1_000_000;
            (curve::sell(&mut x, &mut y, tokens), tokens)
        };
        t.x = x;
        t.y = y;
        push_fill(t, Fill::new(at, r.who, r.flags & (F_BUY | F_DEV | F_GRAD), sol, tokens));
        t.ghost_trades += 1;
        cursor += 1;
        applied += 1;
        if r.flags & F_GRAD != 0 {
            graduated = true;
            break;
        }
    }
    wr_u32(v, V_CURSOR, cursor);
    let backlog = cursor < d.count && trade(v, d.offset as usize + cursor as usize * TR).t_ms / speed <= now;
    if graduated {
        // The real curve completed here: the coin left pump.fun, the round ends.
        t.elapsed_ms = t.elapsed_ms.max(last_at);
        t.end_ms = t.elapsed_ms;
        t.reveal_flags |= R_GRADUATED;
        return Ok(true);
    }
    // While a backlog remains, time only moves as far as the last applied trade.
    t.elapsed_ms = t.elapsed_ms.max(if backlog { last_at } else { now });
    Ok(now >= t.end_ms && !backlog)
}

/// Pick an unplayed launch: start at the random index and walk forward.
fn pick_launch(v: &[u8], n: u16, seed: &[u8; 32]) -> Option<u16> {
    let r = u64::from_le_bytes(seed[..8].try_into().unwrap());
    let start = (r % n as u64) as u16;
    (0..n).map(|k| (start + k) % n).find(|&i| rd_u32(v, VH + i as usize * DIR + 28) & D_PLAYED == 0)
}

fn start_live(t: &mut Table, v: &mut [u8], clock: &Clock, seed: [u8; 32], how: u8) -> Result<()> {
    let n = rd_u16(v, V_N);
    require!(n > 0, ExitError::BadVault);
    let pick = pick_launch(v, n, &seed).ok_or(ExitError::NoLaunchesLeft)?;
    let d = dir(v, pick as usize);
    // Each launch plays once: after its unmask it is public.
    wr_u32(v, VH + pick as usize * DIR + 28, d.flags | D_PLAYED);
    t.played += 1;
    wr_u16(v, V_CUR, pick);
    wr_u32(v, V_CURSOR, 0);
    t.x = d.x0;
    t.y = d.y0;
    t.x0 = d.x0;
    t.y0 = d.y0;
    t.elapsed_ms = 0;
    t.end_ms = (d.window_ms / t.speed.max(1) as u32).min(t.live_ms);
    t.ghost_trades = 0;
    t.player_trades = 0;
    t.round_seq0 = t.fill_seq;
    t.reveal_flags = how;
    t.reveal_catalog = NONE16;
    t.reveal_mint = [0; 32];
    t.reveal_hash = [0; 32];
    t.reveal_name = [0; 32];
    t.reveal_symbol = [0; 16];
    t.reveal_t0 = 0;
    t.reveal_buyers = 0;
    t.reveal_in_profit = 0;
    t.reveal_dev_sold_s = NEVER;
    t.reveal_peak_x100 = 0;
    t.winner = NO_SEAT;
    t.draw_pending = 0;
    t.status = LIVE;
    t.phase_slot = clock.slot;
    t.phase_ts = clock.unix_timestamp;
    Ok(())
}

fn request_draw(ctx: &Context<Crank>, clock: &Clock) -> Result<()> {
    let (id, bump, nonce) = {
        let mut t = ctx.accounts.table.load_mut()?;
        t.vrf_nonce += 1;
        t.draw_pending = 1;
        t.status = DRAWING;
        t.phase_slot = clock.slot;
        t.phase_ts = clock.unix_timestamp;
        (t.id, t.bump, t.vrf_nonce)
    };
    let table_info = ctx.accounts.table.to_account_info();
    let mut caller_seed = [0u8; 32];
    caller_seed[..8].copy_from_slice(&nonce.to_le_bytes());
    caller_seed[8..16].copy_from_slice(&clock.slot.to_le_bytes());
    let mut ix = create_request_randomness_ix_const(
        RequestRandomnessParams {
            payer: table_info.key(),
            oracle_queue: ctx.accounts.oracle_queue.key(),
            callback_program_id: crate::ID,
            callback_discriminator: instruction::OnDraw::DISCRIMINATOR.to_vec(),
            caller_seed,
            accounts_metas: Some(vec![
                SerializableAccountMeta { pubkey: table_info.key(), is_signer: false, is_writable: true },
                SerializableAccountMeta { pubkey: ctx.accounts.vault.key(), is_signer: false, is_writable: true },
            ]),
            callback_args: Some(nonce.to_le_bytes().to_vec()),
        },
        PROGRAM_IDENTITY,
    );
    if let Some(disc) = ix.data.first_mut() {
        *disc = 10; // scoped request, regular priority (as used in Photo Finish)
    }
    invoke_signed(
        &ix,
        &[
            table_info,
            ctx.accounts.program_identity.to_account_info(),
            ctx.accounts.oracle_queue.to_account_info(),
            ctx.accounts.system_program.to_account_info(),
            ctx.accounts.slot_hashes.to_account_info(),
        ],
        &[&[vrf::consts::IDENTITY, &[PROGRAM_IDENTITY_BUMP]], &[TABLE_SEED, &[id], &[bump]]],
    )?;
    Ok(())
}

fn slot_hash_seed(slot_hashes: &AccountInfo) -> Result<[u8; 32]> {
    let data = slot_hashes.try_borrow_data()?;
    let mut seed = [0u8; 32];
    if data.len() >= 8 + 40 {
        seed.copy_from_slice(&data[16..48]);
    }
    Ok(seed)
}

/// The bell: value every seat at the last price, rank them, reveal the coin,
/// and make every seat public.
fn finish<'info>(ctx: &Context<'info, Crank<'info>>, table_key: &Pubkey, clock: &Clock) -> Result<()> {
    let rest = ctx.remaining_accounts;
    require!(rest.len() >= 2 * SEATS, ExitError::MissingSeats);
    let vinfo = ctx.accounts.vault.to_account_info();
    let mut t = ctx.accounts.table.load_mut()?;
    let mut v = vinfo.try_borrow_mut_data()?;
    let round = t.round;
    let (x, y) = (t.x, t.y);
    let mut values: [(u64, usize); SEATS] = [(0, 0); SEATS];
    let mut bumps = [0u8; SEATS];
    let mut count = 0;
    for i in 0..SEATS {
        if t.seats[i].occupied != 1 || t.seats[i].round != round {
            continue;
        }
        let seat_ai = &rest[i];
        let (expected, _) = Pubkey::find_program_address(&[SEAT_SEED, table_key.as_ref(), &[i as u8]], &crate::ID);
        require_keys_eq!(seat_ai.key(), expected, ExitError::BadSeat);
        let seat: Seat = {
            let data = seat_ai.try_borrow_data()?;
            Seat::try_deserialize(&mut &data[..])?
        };
        bumps[i] = seat.bump;
        // What selling the whole bag at the bell would pay, after the fee: the
        // same rule used to measure the launch's real buyers.
        let bag = {
            let (mut sx, mut sy) = (x, y);
            let gross = curve::sell(&mut sx, &mut sy, seat.tokens);
            gross - gross * t.fee_bps as u64 / 10_000
        };
        let value = if seat.round == round { seat.cash + bag } else { t.start_cash };
        let start = t.start_cash.max(1) as i128;
        let pnl = ((value as i128 - start) * 10_000 / start).clamp(i32::MIN as i128, i32::MAX as i128) as i32;
        let si = &mut t.seats[i];
        si.final_value = value;
        si.pnl_bps = pnl;
        si.tokens_end = seat.tokens;
        si.trades = seat.trades;
        values[count] = (value, i);
        count += 1;
    }
    values[..count].sort_by(|a, b| b.0.cmp(&a.0));
    for (rank, (_, i)) in values[..count].iter().enumerate() {
        t.seats[*i].rank = rank as u8;
    }
    t.winner = if count > 0 && values[0].0 > t.start_cash { values[0].1 as u8 } else { NO_SEAT };

    let cur = rd_u16(&v, V_CUR);
    if cur != NONE16 {
        let d = dir(&v, cur as usize);
        t.reveal_mint = d.mint;
        t.reveal_catalog = d.catalog;
        t.reveal_name = d.name;
        t.reveal_symbol = d.symbol;
        t.reveal_t0 = d.t0;
        t.reveal_buyers = d.buyers;
        t.reveal_in_profit = d.in_profit;
        t.reveal_dev_sold_s = d.dev_sold_s;
        t.reveal_peak_x100 = d.peak_x100;
        // "You beat X of its Y real buyers": count the launch's real buyer
        // returns (measured before any game, sorted) below each seat's return.
        for i in 0..SEATS {
            if t.seats[i].occupied == 1 && t.seats[i].round == round {
                t.seats[i].beat = count_below(&v, &d, t.seats[i].pnl_bps);
            }
        }
        // Fingerprint of the exact tape just replayed, so anyone can rebuild it
        // from mainnet and check it matches.
        let start = d.offset as usize;
        t.reveal_hash = solana_sha256_hasher::hash(&v[start..start + d.count as usize * TR]).to_bytes();
        wr_u16(&mut v, V_CUR, NONE16);
    }
    t.status = REVEAL;
    t.phase_slot = clock.slot;
    t.phase_ts = clock.unix_timestamp;
    let occupied: Vec<usize> = (0..SEATS).filter(|&i| t.seats[i].occupied == 1).collect();
    let payout = if t.winner != NO_SEAT && t.prize > 0 {
        Some((t.winner, t.seats[t.winner as usize].player))
    } else {
        None
    };
    let (id, bump, fee_vault) = (t.id, t.bump, t.fee_vault);
    drop(t);
    drop(v);

    // Make the seats public so everyone sees every position at the reveal.
    for i in occupied {
        let seat_ai = &rest[i];
        let perm_ai = &rest[SEATS + i];
        let bump_seat = bumps[i];
        UpdateEphemeralPermissionCpi {
            payer: seat_ai.clone(),
            permissioned_account: seat_ai.clone(),
            permission: perm_ai.clone(),
            vault: ctx.accounts.ephemeral_vault.to_account_info(),
            magic_program: ctx.accounts.magic_program.to_account_info(),
            permission_program: ctx.accounts.permission_program.to_account_info(),
            authority: seat_ai.clone(),
            authority_is_signer: false,
            args: EphemeralMembersArgs { is_private: false, members: vec![] },
        }
        .invoke_signed(&[&[SEAT_SEED, table_key.as_ref(), &[i as u8], &[bump_seat]]])?;
    }

    // Send the results to Solana, and pay the winner there right after the
    // commit lands (a Magic Action that runs `pay_winner` on the base layer).
    require_keys_eq!(ctx.accounts.magic_fee_vault.key(), fee_vault, ExitError::BadFeeVault);
    let table_info = ctx.accounts.table.to_account_info();
    if table_info.lamports() < COMMIT_RESERVE {
        msg!("table below its commit reserve, results stay on the rollup");
        return Ok(());
    }
    let payer = AccountInfo { is_signer: true, ..table_info.clone() };
    let commit = MagicIntentBundleBuilder::new(
        payer.clone(),
        ctx.accounts.magic_context.to_account_info(),
        ctx.accounts.magic_program.to_account_info(),
    )
    .magic_fee_vault(ctx.accounts.magic_fee_vault.to_account_info())
    .commit(&[table_info]);
    let seeds: &[&[u8]] = &[TABLE_SEED, &[id], &[bump]];
    match payout {
        Some((seat, winner)) => {
            let (prize, _) = Pubkey::find_program_address(&[PRIZE_SEED, table_key.as_ref()], &crate::ID);
            let data = anchor_lang::InstructionData::data(&instruction::PayWinner { round, seat });
            let action = CallHandler {
                destination_program: crate::ID,
                accounts: vec![
                    ShortAccountMeta { pubkey: *table_key, is_writable: false },
                    ShortAccountMeta { pubkey: prize, is_writable: true },
                    ShortAccountMeta { pubkey: winner, is_writable: true },
                ],
                args: ActionArgs::new(data),
                escrow_authority: payer,
                compute_units: 60_000,
            };
            commit.add_post_commit_actions([action]).build_and_invoke_signed(&[seeds])?;
            msg!("round {} committed; paying seat {}", round, seat);
        }
        None => {
            commit.build_and_invoke_signed(&[seeds])?;
            msg!("round {} committed; no winner", round);
        }
    }
    Ok(())
}

/// Account metas of the crank instruction, in the order `Crank` expects.
fn crank_metas(table: &Pubkey, fee_vault: &Pubkey) -> Vec<SchedMeta> {
    let (vault, _) = Pubkey::find_program_address(&[VAULT_SEED, table.as_ref()], &crate::ID);
    let mut m = vec![
        SchedMeta::writable(table.to_bytes()),
        SchedMeta::writable(vault.to_bytes()),
        SchedMeta::writable(vrf::consts::DEFAULT_EPHEMERAL_QUEUE.to_bytes()),
        SchedMeta::readonly(PERMISSION_PROGRAM_ID.to_bytes()),
        SchedMeta::writable(EPHEMERAL_VAULT_ID.to_bytes()),
        SchedMeta::readonly(MAGIC_PROGRAM_ID.to_bytes()),
        SchedMeta::writable(MAGIC_CONTEXT_ID.to_bytes()),
        SchedMeta::writable(fee_vault.to_bytes()),
        // added by #[vrf]: program_identity, vrf_program, slot_hashes, system_program
        SchedMeta::readonly(PROGRAM_IDENTITY.to_bytes()),
        SchedMeta::readonly(vrf::consts::VRF_PROGRAM_ID.to_bytes()),
        SchedMeta::readonly(vrf::compat::slot_hashes::ID.to_bytes()),
        SchedMeta::readonly(anchor_lang::system_program::ID.to_bytes()),
    ];
    let mut perms = Vec::with_capacity(SEATS);
    for i in 0..SEATS {
        let (seat, _) = Pubkey::find_program_address(&[SEAT_SEED, table.as_ref(), &[i as u8]], &crate::ID);
        m.push(SchedMeta::writable(seat.to_bytes()));
        let (perm, _) = EphemeralPermission::find_pda(&seat);
        perms.push(perm);
    }
    for p in perms {
        m.push(SchedMeta::writable(p.to_bytes()));
    }
    m
}

// ───────────────────────────── vault access ─────────────────────────────

pub struct DirEntry {
    pub offset: u32,
    pub count: u32,
    pub x0: u64,
    pub y0: u64,
    pub window_ms: u32,
    pub flags: u32,
    pub mint: [u8; 32],
    pub t0: i64,
    pub catalog: u16,
    pub buyers: u16,
    pub in_profit: u16,
    pub dev_sold_s: u16,
    pub peak_x100: u16,
    pub ret_count: u16,
    pub ret_offset: u32,
    pub symbol: [u8; 16],
    pub name: [u8; 32],
}

pub struct TradeRec {
    pub t_ms: u32,
    pub amt: u32,
    pub who: u16,
    pub flags: u8,
}

fn dir(v: &[u8], i: usize) -> DirEntry {
    let o = VH + i * DIR;
    DirEntry {
        offset: rd_u32(v, o),
        count: rd_u32(v, o + 4),
        x0: rd_u64(v, o + 8),
        y0: rd_u64(v, o + 16),
        window_ms: rd_u32(v, o + 24),
        flags: rd_u32(v, o + 28),
        mint: v[o + 32..o + 64].try_into().unwrap(),
        t0: rd_u64(v, o + 64) as i64,
        catalog: rd_u16(v, o + 72),
        buyers: rd_u16(v, o + 74),
        in_profit: rd_u16(v, o + 76),
        dev_sold_s: rd_u16(v, o + 78),
        peak_x100: rd_u16(v, o + 80),
        ret_count: rd_u16(v, o + 82),
        ret_offset: rd_u32(v, o + 84),
        symbol: v[o + 88..o + 104].try_into().unwrap(),
        name: v[o + 104..o + 136].try_into().unwrap(),
    }
}

/// How many of the launch's real buyers did worse than `pnl_bps`.
fn count_below(v: &[u8], d: &DirEntry, pnl_bps: i32) -> u16 {
    let (mut lo, mut hi) = (0usize, d.ret_count as usize);
    while lo < hi {
        let mid = (lo + hi) / 2;
        let r = rd_u32(v, d.ret_offset as usize + mid * 4) as i32;
        if r < pnl_bps {
            lo = mid + 1;
        } else {
            hi = mid;
        }
    }
    lo as u16
}

fn trade(v: &[u8], o: usize) -> TradeRec {
    TradeRec { t_ms: rd_u32(v, o), amt: rd_u32(v, o + 4), who: rd_u16(v, o + 8), flags: v[o + 10] }
}

fn rd_u16(v: &[u8], o: usize) -> u16 {
    u16::from_le_bytes([v[o], v[o + 1]])
}
fn rd_u32(v: &[u8], o: usize) -> u32 {
    u32::from_le_bytes(v[o..o + 4].try_into().unwrap())
}
fn rd_u64(v: &[u8], o: usize) -> u64 {
    u64::from_le_bytes(v[o..o + 8].try_into().unwrap())
}
fn wr_u16(v: &mut [u8], o: usize, x: u16) {
    v[o..o + 2].copy_from_slice(&x.to_le_bytes());
}
fn wr_u32(v: &mut [u8], o: usize, x: u32) {
    v[o..o + 4].copy_from_slice(&x.to_le_bytes());
}

// ───────────────────────────── state ─────────────────────────────

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy)]
pub struct TableConfig {
    pub lobby_ms: u32,
    pub live_ms: u32,
    pub reveal_ms: u32,
    pub draw_timeout_ms: u32,
    pub speed: u16,
    pub fee_bps: u16,
    pub start_cash: u64,
    pub prize: u64,
}

#[account(zero_copy)]
#[repr(C)]
pub struct Table {
    pub authority: Pubkey,
    pub vault: Pubkey,
    pub crank: Pubkey,
    /// The validator's fee vault the results commit pays through.
    pub fee_vault: Pubkey,
    pub round: u64,
    pub vrf_nonce: u64,
    pub fill_seq: u64,
    pub round_seq0: u64,
    pub x: u64,
    pub y: u64,
    pub x0: u64,
    pub y0: u64,
    pub start_cash: u64,
    pub prize: u64,
    pub phase_slot: u64,
    pub phase_ts: i64,
    pub lobby_ms: u32,
    pub live_ms: u32,
    pub reveal_ms: u32,
    pub draw_timeout_ms: u32,
    pub elapsed_ms: u32,
    pub end_ms: u32,
    pub ghost_trades: u32,
    pub player_trades: u32,
    pub speed: u16,
    pub fee_bps: u16,
    pub n_launches: u16,
    pub reveal_catalog: u16,
    /// Launches already played from this vault.
    pub played: u16,
    pub reveal_buyers: u16,
    pub reveal_in_profit: u16,
    /// Seconds after launch the dev first sold, or NEVER.
    pub reveal_dev_sold_s: u16,
    /// Peak price inside the window, as a multiple of the start, x100.
    pub reveal_peak_x100: u16,
    pub bump: u8,
    pub id: u8,
    pub status: u8,
    pub sealed: u8,
    pub draw_pending: u8,
    pub winner: u8,
    pub reveal_flags: u8,
    pub _pad: u8,
    pub _pad2: [u8; 6],
    /// Unix time the real launch was created.
    pub reveal_t0: i64,
    pub reveal_mint: [u8; 32],
    /// sha256 of the replayed tape's records, set at the bell.
    pub reveal_hash: [u8; 32],
    pub reveal_name: [u8; 32],
    pub reveal_symbol: [u8; 16],
    pub seats: [SeatInfo; SEATS],
    pub fills: [Fill; FILLS],
}

/// The table's prize pool on Solana (never delegated).
#[account]
pub struct Prize {
    pub table: Pubkey,
    pub last_round: u64,
    pub rounds_paid: u64,
    pub paid_total: u64,
    pub bump: u8,
}

impl Prize {
    pub const SPACE: usize = 8 + 32 + 8 * 3 + 1;
}

#[zero_copy]
#[repr(C)]
pub struct SeatInfo {
    pub player: Pubkey,
    pub round: u64,
    pub final_value: u64,
    pub tokens_end: u64,
    pub name: [u8; 12],
    pub pnl_bps: i32,
    pub trades: u16,
    pub occupied: u8,
    pub rank: u8,
    /// How many of the launch's real buyers this seat beat, set at the bell.
    pub beat: u16,
    pub _pad: [u8; 2],
}

#[zero_copy]
#[repr(C)]
pub struct Fill {
    pub sol: u64,
    pub tokens: u64,
    pub x_after: u64,
    pub y_after: u64,
    pub t_ms: u32,
    pub who: u16,
    pub flags: u8,
    pub _pad: u8,
}

impl Fill {
    fn new(t_ms: u32, who: u16, flags: u8, sol: u64, tokens: u64) -> Self {
        Fill { sol, tokens, x_after: 0, y_after: 0, t_ms, who, flags, _pad: 0 }
    }
}

#[account]
pub struct Seat {
    pub table: Pubkey,
    pub player: Pubkey,
    pub round: u64,
    pub cash: u64,
    pub tokens: u64,
    pub spent: u64,
    pub got: u64,
    pub trades: u16,
    pub index: u8,
    pub bump: u8,
}

impl Seat {
    pub const SPACE: usize = 8 + 32 + 32 + 8 * 5 + 2 + 1 + 1;
}

// ───────────────────────────── contexts ─────────────────────────────

#[derive(Accounts)]
#[instruction(id: u8)]
pub struct InitTable<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,
    #[account(init, payer = authority, space = 8 + std::mem::size_of::<Table>(), seeds = [TABLE_SEED, &[id]], bump)]
    pub table: AccountLoader<'info, Table>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(index: u8)]
pub struct InitSeat<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,
    #[account(has_one = authority)]
    pub table: AccountLoader<'info, Table>,
    #[account(init, payer = authority, space = Seat::SPACE, seeds = [SEAT_SEED, table.key().as_ref(), &[index]], bump)]
    pub seat: Account<'info, Seat>,
    pub system_program: Program<'info, System>,
}

#[delegate]
#[derive(Accounts)]
#[instruction(id: u8)]
pub struct DelegateTable<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    /// CHECK: the table PDA to delegate
    #[account(mut, del, seeds = [TABLE_SEED, &[id]], bump)]
    pub pda: AccountInfo<'info>,
}

#[delegate]
#[derive(Accounts)]
#[instruction(index: u8)]
pub struct DelegateSeat<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    /// CHECK: the table this seat belongs to
    pub table: AccountInfo<'info>,
    /// CHECK: the seat PDA to delegate
    #[account(mut, del, seeds = [SEAT_SEED, table.key().as_ref(), &[index]], bump)]
    pub pda: AccountInfo<'info>,
}

#[derive(Accounts)]
pub struct HouseTable<'info> {
    pub authority: Signer<'info>,
    #[account(mut, has_one = authority)]
    pub table: AccountLoader<'info, Table>,
}

#[derive(Accounts)]
pub struct TablePermission<'info> {
    pub authority: Signer<'info>,
    #[account(mut, has_one = authority)]
    pub table: AccountLoader<'info, Table>,
    /// CHECK: permission PDA, checked by the permission program
    #[account(mut)]
    pub permission: UncheckedAccount<'info>,
    /// CHECK: permission program
    #[account(address = PERMISSION_PROGRAM_ID)]
    pub permission_program: UncheckedAccount<'info>,
    /// CHECK: ephemeral rent vault
    #[account(mut, address = EPHEMERAL_VAULT_ID)]
    pub ephemeral_vault: UncheckedAccount<'info>,
    /// CHECK: magic program
    #[account(address = MAGIC_PROGRAM_ID)]
    pub magic_program: UncheckedAccount<'info>,
}

#[derive(Accounts)]
#[instruction(index: u8)]
pub struct SeatPermission<'info> {
    pub authority: Signer<'info>,
    #[account(has_one = authority)]
    pub table: AccountLoader<'info, Table>,
    #[account(mut, seeds = [SEAT_SEED, table.key().as_ref(), &[index]], bump = seat.bump)]
    pub seat: Account<'info, Seat>,
    /// CHECK: permission PDA, checked by the permission program
    #[account(mut)]
    pub permission: UncheckedAccount<'info>,
    /// CHECK: permission program
    #[account(address = PERMISSION_PROGRAM_ID)]
    pub permission_program: UncheckedAccount<'info>,
    /// CHECK: ephemeral rent vault
    #[account(mut, address = EPHEMERAL_VAULT_ID)]
    pub ephemeral_vault: UncheckedAccount<'info>,
    /// CHECK: magic program
    #[account(address = MAGIC_PROGRAM_ID)]
    pub magic_program: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct CreateVault<'info> {
    pub authority: Signer<'info>,
    #[account(mut, has_one = authority)]
    pub table: AccountLoader<'info, Table>,
    /// CHECK: ER-only vault PDA, created here
    #[account(mut, seeds = [VAULT_SEED, table.key().as_ref()], bump)]
    pub vault: UncheckedAccount<'info>,
    /// CHECK: permission PDA of the vault
    #[account(mut)]
    pub permission: UncheckedAccount<'info>,
    /// CHECK: permission program
    #[account(address = PERMISSION_PROGRAM_ID)]
    pub permission_program: UncheckedAccount<'info>,
    /// CHECK: ephemeral rent vault
    #[account(mut, address = EPHEMERAL_VAULT_ID)]
    pub ephemeral_vault: UncheckedAccount<'info>,
    /// CHECK: magic program
    #[account(address = MAGIC_PROGRAM_ID)]
    pub magic_program: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct HouseVault<'info> {
    pub authority: Signer<'info>,
    #[account(has_one = authority)]
    pub table: AccountLoader<'info, Table>,
    /// CHECK: the table's vault
    #[account(mut, seeds = [VAULT_SEED, table.key().as_ref()], bump, owner = crate::ID)]
    pub vault: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct SealVault<'info> {
    pub authority: Signer<'info>,
    #[account(mut, has_one = authority)]
    pub table: AccountLoader<'info, Table>,
    /// CHECK: the table's vault
    #[account(mut, seeds = [VAULT_SEED, table.key().as_ref()], bump, owner = crate::ID)]
    pub vault: UncheckedAccount<'info>,
    /// CHECK: permission PDA of the vault
    #[account(mut)]
    pub permission: UncheckedAccount<'info>,
    /// CHECK: permission program
    #[account(address = PERMISSION_PROGRAM_ID)]
    pub permission_program: UncheckedAccount<'info>,
    /// CHECK: ephemeral rent vault
    #[account(mut, address = EPHEMERAL_VAULT_ID)]
    pub ephemeral_vault: UncheckedAccount<'info>,
    /// CHECK: magic program
    #[account(address = MAGIC_PROGRAM_ID)]
    pub magic_program: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct ScheduleCrank<'info> {
    pub authority: Signer<'info>,
    #[account(mut, has_one = authority)]
    pub table: AccountLoader<'info, Table>,
    /// CHECK: Hydra crank PDA [b"crank", table, seed], checked in the handler
    #[account(mut)]
    pub crank: UncheckedAccount<'info>,
    /// CHECK: ephemeral rent vault
    #[account(mut, address = EPHEMERAL_VAULT_ID)]
    pub ephemeral_vault: UncheckedAccount<'info>,
    /// CHECK: magic program
    #[account(address = MAGIC_PROGRAM_ID)]
    pub magic_program: UncheckedAccount<'info>,
    /// CHECK: Hydra ephemeral program
    #[account(address = Pubkey::new_from_array(hydra_api::ephemeral::ID.to_bytes()))]
    pub hydra_program: UncheckedAccount<'info>,
    /// CHECK: the validator's magic fee vault (delegation program PDA); the
    /// crank must pass this same account to commit results
    pub magic_fee_vault: UncheckedAccount<'info>,
}

#[derive(Accounts)]
#[instruction(index: u8)]
pub struct Join<'info> {
    pub player: Signer<'info>,
    #[account(mut)]
    pub table: AccountLoader<'info, Table>,
    #[account(mut, seeds = [SEAT_SEED, table.key().as_ref(), &[index]], bump = seat.bump)]
    pub seat: Account<'info, Seat>,
    /// CHECK: permission PDA of the seat
    #[account(mut)]
    pub permission: UncheckedAccount<'info>,
    /// CHECK: permission program
    #[account(address = PERMISSION_PROGRAM_ID)]
    pub permission_program: UncheckedAccount<'info>,
    /// CHECK: ephemeral rent vault
    #[account(mut, address = EPHEMERAL_VAULT_ID)]
    pub ephemeral_vault: UncheckedAccount<'info>,
    /// CHECK: magic program
    #[account(address = MAGIC_PROGRAM_ID)]
    pub magic_program: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct Trade<'info> {
    pub player: Signer<'info>,
    #[account(mut)]
    pub table: AccountLoader<'info, Table>,
    /// CHECK: the table's vault
    #[account(mut, seeds = [VAULT_SEED, table.key().as_ref()], bump, owner = crate::ID)]
    pub vault: UncheckedAccount<'info>,
    #[account(mut, has_one = player, constraint = seat.table == table.key() @ ExitError::BadSeat)]
    pub seat: Account<'info, Seat>,
}

#[vrf]
#[derive(Accounts)]
pub struct Crank<'info> {
    #[account(mut)]
    pub table: AccountLoader<'info, Table>,
    /// CHECK: the table's vault
    #[account(mut, seeds = [VAULT_SEED, table.key().as_ref()], bump, owner = crate::ID)]
    pub vault: UncheckedAccount<'info>,
    /// CHECK: VRF oracle queue
    #[account(mut, address = vrf::consts::DEFAULT_EPHEMERAL_QUEUE)]
    pub oracle_queue: UncheckedAccount<'info>,
    /// CHECK: permission program
    #[account(address = PERMISSION_PROGRAM_ID)]
    pub permission_program: UncheckedAccount<'info>,
    /// CHECK: ephemeral rent vault
    #[account(mut, address = EPHEMERAL_VAULT_ID)]
    pub ephemeral_vault: UncheckedAccount<'info>,
    /// CHECK: magic program
    #[account(address = MAGIC_PROGRAM_ID)]
    pub magic_program: UncheckedAccount<'info>,
    /// CHECK: magic context, where the results commit is scheduled
    #[account(mut, address = MAGIC_CONTEXT_ID)]
    pub magic_context: UncheckedAccount<'info>,
    /// CHECK: must equal the fee vault recorded at schedule time (checked in finish)
    #[account(mut)]
    pub magic_fee_vault: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct OnDraw<'info> {
    /// Proves the VRF program issued this callback for this program.
    #[account(address = VRF_CALLBACK_IDENTITY)]
    pub vrf_program_identity: Signer<'info>,
    #[account(mut)]
    pub table: AccountLoader<'info, Table>,
    /// CHECK: the table's vault
    #[account(mut, seeds = [VAULT_SEED, table.key().as_ref()], bump, owner = crate::ID)]
    pub vault: UncheckedAccount<'info>,
}

#[derive(Accounts)]
#[instruction(id: u8)]
pub struct InitPrize<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,
    /// CHECK: the table PDA (owned by the delegation program once delegated)
    #[account(seeds = [TABLE_SEED, &[id]], bump)]
    pub table: UncheckedAccount<'info>,
    #[account(init, payer = authority, space = Prize::SPACE, seeds = [PRIZE_SEED, table.key().as_ref()], bump)]
    pub prize: Account<'info, Prize>,
    pub system_program: Program<'info, System>,
}

#[action]
#[derive(Accounts)]
pub struct PayWinner<'info> {
    /// CHECK: the table as last committed from the rollup; checked in pay_out
    pub table: UncheckedAccount<'info>,
    #[account(mut, seeds = [PRIZE_SEED, table.key().as_ref()], bump = prize.bump)]
    pub prize: Account<'info, Prize>,
    /// CHECK: must be the winner the committed table names; checked in pay_out
    #[account(mut)]
    pub winner: UncheckedAccount<'info>,
    /// CHECK: the program that scheduled the action
    #[account(address = crate::ID)]
    pub source_program: UncheckedAccount<'info>,
    /// CHECK: the payer identity the action was scheduled with: our table, so
    /// only actions this program scheduled can drive the payout
    #[account(address = table.key())]
    pub escrow_auth: UncheckedAccount<'info>,
    /// CHECK: only the delegation program can sign for this PDA (derivation
    /// checked in the handler), which proves the call came from a real commit
    #[account(signer)]
    pub escrow: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct ClaimPrize<'info> {
    /// CHECK: the table as last committed from the rollup; checked in pay_out
    pub table: UncheckedAccount<'info>,
    #[account(mut, seeds = [PRIZE_SEED, table.key().as_ref()], bump = prize.bump)]
    pub prize: Account<'info, Prize>,
    /// CHECK: must be the winner the committed table names; checked in pay_out
    #[account(mut)]
    pub winner: UncheckedAccount<'info>,
}

#[error_code]
pub enum ExitError {
    #[msg("Bad config")]
    BadConfig,
    #[msg("No such seat")]
    BadSeat,
    #[msg("Seat taken")]
    SeatTaken,
    #[msg("Already seated at this table")]
    AlreadySeated,
    #[msg("A round is running; join the next one")]
    RoundRunning,
    #[msg("Table not ready")]
    NotReady,
    #[msg("Vault already sealed")]
    Sealed,
    #[msg("Bad vault data")]
    BadVault,
    #[msg("Market closed")]
    MarketClosed,
    #[msg("Not seated in this round")]
    NotInRound,
    #[msg("Bad amount")]
    BadAmount,
    #[msg("Crank account does not match")]
    BadCrank,
    #[msg("Table needs more lamports")]
    NeedsFunds,
    #[msg("Seat accounts missing")]
    MissingSeats,
    #[msg("Not this program's table")]
    BadTable,
    #[msg("That wallet did not win this round")]
    NoWinner,
    #[msg("This round was already paid")]
    AlreadyPaid,
    #[msg("Not sent by a Magic Action")]
    NotAction,
    #[msg("Wrong fee vault")]
    BadFeeVault,
    #[msg("Every launch in this vault has been played")]
    NoLaunchesLeft,
}
