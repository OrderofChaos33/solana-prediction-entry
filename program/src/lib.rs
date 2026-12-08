//! Binary prediction market — native Solana program (no Anchor).
//!
//! Lifecycle: CreateMarket -> Buy (YES/NO with SOL) -> Resolve (authority)
//! -> Claim (winners split the whole pool proportionally to winning shares).
//!
//! Accounts
//! - Market PDA   seeds: ["market", authority, market_id_le]
//! - Vault PDA    seeds: ["vault", market]            (program-owned, holds the SOL pool)
//! - Position PDA seeds: ["position", market, user]   (per-user shares)
//!
//! Instructions (first byte = tag)
//! - 0 CreateMarket { market_id: u64, market_bump: u8, vault_bump: u8, q_len: u16, question: bytes }
//!     accounts: [authority(signer, mut), market(mut), vault(mut), system_program]
//! - 1 Buy { side: u8 (1 = YES, 0 = NO), amount: u64, position_bump: u8 }
//!     accounts: [user(signer, mut), market(mut), vault(mut), position(mut), system_program]
//! - 2 Resolve { outcome_yes: u8 }
//!     accounts: [authority(signer), market(mut)]
//! - 3 Claim {}
//!     accounts: [user(signer, mut), market(mut), vault(mut), position(mut)]

use solana_program::{
    account_info::{next_account_info, AccountInfo},
    entrypoint,
    entrypoint::ProgramResult,
    msg,
    program::{invoke, invoke_signed},
    program_error::ProgramError,
    pubkey::Pubkey,
    rent::Rent,
    system_instruction,
    sysvar::Sysvar,
};

// Custom error codes (ProgramError::Custom)
pub const ERR_MARKET_RESOLVED: u32 = 1; // buy after resolve, or resolve twice
pub const ERR_NOT_RESOLVED: u32 = 2; // claim before resolve
pub const ERR_UNAUTHORIZED: u32 = 3; // resolve by non-authority
pub const ERR_NOTHING_TO_CLAIM: u32 = 4; // no winning shares
pub const ERR_ALREADY_CLAIMED: u32 = 5; // double claim
pub const ERR_INVALID_SIDE: u32 = 6;
pub const ERR_INVALID_ACCOUNT: u32 = 7;
pub const ERR_INVALID_AMOUNT: u32 = 8;

// Market account layout (fixed size)
pub const MARKET_LEN: usize = 262;
const Q_MAX: usize = 200;
// offsets
const M_AUTHORITY: usize = 0; // 32
const M_ID: usize = 32; // u64
const M_YES: usize = 40; // u64
const M_NO: usize = 48; // u64
const M_RESOLVED: usize = 56; // u8
const M_OUTCOME_YES: usize = 57; // u8
const M_BUMP: usize = 58; // u8
const M_VAULT_BUMP: usize = 59; // u8
const M_QLEN: usize = 60; // u16
const M_Q: usize = 62; // bytes [Q_MAX]

// Position account layout
pub const POSITION_LEN: usize = 82;
const P_OWNER: usize = 0; // 32
const P_MARKET: usize = 32; // 32
const P_YES: usize = 64; // u64
const P_NO: usize = 72; // u64
const P_CLAIMED: usize = 80; // u8
const P_BUMP: usize = 81; // u8

pub const VAULT_LEN: usize = 8;

fn read_u64(data: &[u8], off: usize) -> u64 {
    u64::from_le_bytes(data[off..off + 8].try_into().unwrap())
}
fn write_u64(data: &mut [u8], off: usize, v: u64) {
    data[off..off + 8].copy_from_slice(&v.to_le_bytes());
}

/// Pure payout math: a winner's share of the whole pool, proportional to
/// their winning shares. Integer division (dust stays in the vault).
pub fn compute_payout(winning_shares: u64, total_pool: u64, winning_pool: u64) -> u64 {
    if winning_pool == 0 || winning_shares == 0 {
        return 0;
    }
    ((winning_shares as u128 * total_pool as u128) / winning_pool as u128) as u64
}

entrypoint!(process_instruction);

pub fn process_instruction(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    instruction_data: &[u8],
) -> ProgramResult {
    if instruction_data.is_empty() {
        return Err(ProgramError::InvalidInstructionData);
    }
    match instruction_data[0] {
        0 => create_market(program_id, accounts, instruction_data),
        1 => buy(program_id, accounts, instruction_data),
        2 => resolve(program_id, accounts, instruction_data),
        3 => claim(program_id, accounts, instruction_data),
        _ => Err(ProgramError::InvalidInstructionData),
    }
}

fn create_market(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let iter = &mut accounts.iter();
    let authority = next_account_info(iter)?;
    let market = next_account_info(iter)?;
    let vault = next_account_info(iter)?;
    let system_program = next_account_info(iter)?;

    if !authority.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    // data: [0, market_id(8), market_bump(1), vault_bump(1), q_len(2), question..]
    if data.len() < 13 {
        return Err(ProgramError::InvalidInstructionData);
    }
    let market_id = u64::from_le_bytes(data[1..9].try_into().unwrap());
    let market_bump = data[9];
    let vault_bump = data[10];
    let q_len = u16::from_le_bytes(data[11..13].try_into().unwrap()) as usize;
    if q_len > Q_MAX || data.len() < 13 + q_len {
        return Err(ProgramError::InvalidInstructionData);
    }
    let question = &data[13..13 + q_len];

    // Verify PDAs
    let market_seeds: &[&[u8]] = &[
        b"market",
        authority.key.as_ref(),
        &market_id.to_le_bytes(),
    ];
    let expected_market =
        Pubkey::create_program_address(&[market_seeds[0], market_seeds[1], market_seeds[2], &[market_bump]], program_id)
            .map_err(|_| ProgramError::Custom(ERR_INVALID_ACCOUNT))?;
    if expected_market != *market.key {
        return Err(ProgramError::Custom(ERR_INVALID_ACCOUNT));
    }
    let vault_seeds: &[&[u8]] = &[b"vault", market.key.as_ref()];
    let expected_vault =
        Pubkey::create_program_address(&[vault_seeds[0], vault_seeds[1], &[vault_bump]], program_id)
            .map_err(|_| ProgramError::Custom(ERR_INVALID_ACCOUNT))?;
    if expected_vault != *vault.key {
        return Err(ProgramError::Custom(ERR_INVALID_ACCOUNT));
    }

    let rent = Rent::get()?;

    // Create the market account
    invoke_signed(
        &system_instruction::create_account(
            authority.key,
            market.key,
            rent.minimum_balance(MARKET_LEN),
            MARKET_LEN as u64,
            program_id,
        ),
        &[authority.clone(), market.clone(), system_program.clone()],
        &[&[
            b"market",
            authority.key.as_ref(),
            &market_id.to_le_bytes(),
            &[market_bump],
        ]],
    )?;

    // Create the vault (program-owned so the program can pay winners out of it)
    invoke_signed(
        &system_instruction::create_account(
            authority.key,
            vault.key,
            rent.minimum_balance(VAULT_LEN),
            VAULT_LEN as u64,
            program_id,
        ),
        &[authority.clone(), vault.clone(), system_program.clone()],
        &[&[b"vault", market.key.as_ref(), &[vault_bump]]],
    )?;

    // Initialize market state
    let mut d = market.try_borrow_mut_data()?;
    d[M_AUTHORITY..M_AUTHORITY + 32].copy_from_slice(authority.key.as_ref());
    write_u64(&mut d, M_ID, market_id);
    write_u64(&mut d, M_YES, 0);
    write_u64(&mut d, M_NO, 0);
    d[M_RESOLVED] = 0;
    d[M_OUTCOME_YES] = 0;
    d[M_BUMP] = market_bump;
    d[M_VAULT_BUMP] = vault_bump;
    d[M_QLEN..M_QLEN + 2].copy_from_slice(&(q_len as u16).to_le_bytes());
    d[M_Q..M_Q + q_len].copy_from_slice(question);

    msg!("Market {} created", market_id);
    Ok(())
}

fn buy(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let iter = &mut accounts.iter();
    let user = next_account_info(iter)?;
    let market = next_account_info(iter)?;
    let vault = next_account_info(iter)?;
    let position = next_account_info(iter)?;
    let system_program = next_account_info(iter)?;

    if !user.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    if market.owner != program_id || vault.owner != program_id {
        return Err(ProgramError::Custom(ERR_INVALID_ACCOUNT));
    }
    // data: [1, side(1), amount(8), position_bump(1)]
    if data.len() < 11 {
        return Err(ProgramError::InvalidInstructionData);
    }
    let side = data[1];
    if side > 1 {
        return Err(ProgramError::Custom(ERR_INVALID_SIDE));
    }
    let amount = u64::from_le_bytes(data[2..10].try_into().unwrap());
    if amount == 0 {
        return Err(ProgramError::Custom(ERR_INVALID_AMOUNT));
    }
    let position_bump = data[10];

    {
        let d = market.try_borrow_data()?;
        if d[M_RESOLVED] != 0 {
            return Err(ProgramError::Custom(ERR_MARKET_RESOLVED));
        }
        // Vault must be this market's vault
        let vb = d[M_VAULT_BUMP];
        let expected_vault = Pubkey::create_program_address(
            &[b"vault", market.key.as_ref(), &[vb]],
            program_id,
        )
        .map_err(|_| ProgramError::Custom(ERR_INVALID_ACCOUNT))?;
        if expected_vault != *vault.key {
            return Err(ProgramError::Custom(ERR_INVALID_ACCOUNT));
        }
    }

    // Create the position account on first buy
    if position.owner != program_id {
        let expected_position = Pubkey::create_program_address(
            &[
                b"position",
                market.key.as_ref(),
                user.key.as_ref(),
                &[position_bump],
            ],
            program_id,
        )
        .map_err(|_| ProgramError::Custom(ERR_INVALID_ACCOUNT))?;
        if expected_position != *position.key {
            return Err(ProgramError::Custom(ERR_INVALID_ACCOUNT));
        }
        let rent = Rent::get()?;
        invoke_signed(
            &system_instruction::create_account(
                user.key,
                position.key,
                rent.minimum_balance(POSITION_LEN),
                POSITION_LEN as u64,
                program_id,
            ),
            &[user.clone(), position.clone(), system_program.clone()],
            &[&[
                b"position",
                market.key.as_ref(),
                user.key.as_ref(),
                &[position_bump],
            ]],
        )?;
        let mut pd = position.try_borrow_mut_data()?;
        pd[P_OWNER..P_OWNER + 32].copy_from_slice(user.key.as_ref());
        pd[P_MARKET..P_MARKET + 32].copy_from_slice(market.key.as_ref());
        write_u64(&mut pd, P_YES, 0);
        write_u64(&mut pd, P_NO, 0);
        pd[P_CLAIMED] = 0;
        pd[P_BUMP] = position_bump;
    } else {
        // Existing position must belong to this user + market
        let pd = position.try_borrow_data()?;
        if &pd[P_OWNER..P_OWNER + 32] != user.key.as_ref()
            || &pd[P_MARKET..P_MARKET + 32] != market.key.as_ref()
        {
            return Err(ProgramError::Custom(ERR_INVALID_ACCOUNT));
        }
    }

    // Move the SOL into the vault
    invoke(
        &system_instruction::transfer(user.key, vault.key, amount),
        &[user.clone(), vault.clone(), system_program.clone()],
    )?;

    // Book the shares (1 lamport = 1 share)
    {
        let mut pd = position.try_borrow_mut_data()?;
        if side == 1 {
            let v = read_u64(&pd, P_YES);
            write_u64(&mut pd, P_YES, v + amount);
        } else {
            let v = read_u64(&pd, P_NO);
            write_u64(&mut pd, P_NO, v + amount);
        }
    }
    {
        let mut d = market.try_borrow_mut_data()?;
        if side == 1 {
            let v = read_u64(&d, M_YES);
            write_u64(&mut d, M_YES, v + amount);
        } else {
            let v = read_u64(&d, M_NO);
            write_u64(&mut d, M_NO, v + amount);
        }
    }
    msg!("Buy side={} amount={}", side, amount);
    Ok(())
}

fn resolve(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let iter = &mut accounts.iter();
    let authority = next_account_info(iter)?;
    let market = next_account_info(iter)?;

    if !authority.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    if market.owner != program_id {
        return Err(ProgramError::Custom(ERR_INVALID_ACCOUNT));
    }
    // data: [2, outcome_yes(1)]
    if data.len() < 2 {
        return Err(ProgramError::InvalidInstructionData);
    }
    let outcome_yes = data[1];
    if outcome_yes > 1 {
        return Err(ProgramError::InvalidInstructionData);
    }

    let mut d = market.try_borrow_mut_data()?;
    if &d[M_AUTHORITY..M_AUTHORITY + 32] != authority.key.as_ref() {
        return Err(ProgramError::Custom(ERR_UNAUTHORIZED));
    }
    if d[M_RESOLVED] != 0 {
        return Err(ProgramError::Custom(ERR_MARKET_RESOLVED));
    }
    d[M_RESOLVED] = 1;
    d[M_OUTCOME_YES] = outcome_yes;
    msg!("Market resolved outcome_yes={}", outcome_yes);
    Ok(())
}

fn claim(program_id: &Pubkey, accounts: &[AccountInfo], _data: &[u8]) -> ProgramResult {
    let iter = &mut accounts.iter();
    let user = next_account_info(iter)?;
    let market = next_account_info(iter)?;
    let vault = next_account_info(iter)?;
    let position = next_account_info(iter)?;

    if !user.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    if market.owner != program_id || vault.owner != program_id || position.owner != program_id {
        return Err(ProgramError::Custom(ERR_INVALID_ACCOUNT));
    }

    let (yes_pool, no_pool, outcome_yes) = {
        let d = market.try_borrow_data()?;
        if d[M_RESOLVED] == 0 {
            return Err(ProgramError::Custom(ERR_NOT_RESOLVED));
        }
        // Vault must be this market's vault
        let vb = d[M_VAULT_BUMP];
        let expected_vault = Pubkey::create_program_address(
            &[b"vault", market.key.as_ref(), &[vb]],
            program_id,
        )
        .map_err(|_| ProgramError::Custom(ERR_INVALID_ACCOUNT))?;
        if expected_vault != *vault.key {
            return Err(ProgramError::Custom(ERR_INVALID_ACCOUNT));
        }
        (
            read_u64(&d, M_YES),
            read_u64(&d, M_NO),
            d[M_OUTCOME_YES],
        )
    };

    let payout = {
        let mut pd = position.try_borrow_mut_data()?;
        if &pd[P_OWNER..P_OWNER + 32] != user.key.as_ref()
            || &pd[P_MARKET..P_MARKET + 32] != market.key.as_ref()
        {
            return Err(ProgramError::Custom(ERR_INVALID_ACCOUNT));
        }
        if pd[P_CLAIMED] != 0 {
            return Err(ProgramError::Custom(ERR_ALREADY_CLAIMED));
        }
        let winning_shares = if outcome_yes == 1 {
            read_u64(&pd, P_YES)
        } else {
            read_u64(&pd, P_NO)
        };
        let winning_pool = if outcome_yes == 1 { yes_pool } else { no_pool };
        let p = compute_payout(winning_shares, yes_pool + no_pool, winning_pool);
        if p == 0 {
            return Err(ProgramError::Custom(ERR_NOTHING_TO_CLAIM));
        }
        pd[P_CLAIMED] = 1;
        p
    };

    // Pay out of the program-owned vault
    let vault_balance = vault.lamports();
    if payout > vault_balance {
        return Err(ProgramError::Custom(ERR_NOTHING_TO_CLAIM));
    }
    **vault.try_borrow_mut_lamports()? -= payout;
    **user.try_borrow_mut_lamports()? += payout;
    msg!("Claim paid {}", payout);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::compute_payout;

    #[test]
    fn sole_winner_takes_pool() {
        // 0.4 YES of 0.4 winning pool, 0.75 total -> 0.75
        assert_eq!(compute_payout(400_000_000, 750_000_000, 400_000_000), 750_000_000);
    }
    #[test]
    fn two_winners_split_proportionally() {
        // two winners 0.2 each, winning pool 0.4, total 0.8 -> 0.4 each
        assert_eq!(compute_payout(200_000_000, 800_000_000, 400_000_000), 400_000_000);
    }
    #[test]
    fn loser_gets_zero() {
        assert_eq!(compute_payout(0, 800_000_000, 400_000_000), 0);
    }
    #[test]
    fn empty_winning_pool_is_zero() {
        assert_eq!(compute_payout(10, 10, 0), 0);
    }
}
