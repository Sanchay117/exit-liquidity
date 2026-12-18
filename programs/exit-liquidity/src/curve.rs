//! pump.fun's bonding curve: constant product on virtual reserves.
//! `x` is virtual SOL (lamports), `y` is virtual tokens (raw, 6 decimals).
//! Rounding always favours the curve, as pump.fun's does.

/// Put `sol_in` lamports into the curve; returns tokens out.
pub fn buy(x: &mut u64, y: &mut u64, sol_in: u64) -> u64 {
    if sol_in == 0 || *y == 0 {
        return 0;
    }
    let k = *x as u128 * *y as u128;
    let new_x = *x as u128 + sol_in as u128;
    let new_y = div_ceil(k, new_x);
    let out = (*y as u128).saturating_sub(new_y);
    *x = new_x.min(u64::MAX as u128) as u64;
    *y = new_y as u64;
    out as u64
}

/// Put `tokens_in` raw tokens into the curve; returns lamports out.
pub fn sell(x: &mut u64, y: &mut u64, tokens_in: u64) -> u64 {
    if tokens_in == 0 || *x == 0 {
        return 0;
    }
    let k = *x as u128 * *y as u128;
    let new_y = *y as u128 + tokens_in as u128;
    let new_x = div_ceil(k, new_y);
    let out = (*x as u128).saturating_sub(new_x);
    *x = new_x as u64;
    *y = new_y.min(u64::MAX as u128) as u64;
    out as u64
}

/// Lamports a bag of `tokens` is worth at the spot price x / y.
pub fn spot_value(x: u64, y: u64, tokens: u64) -> u64 {
    if y == 0 {
        return 0;
    }
    (tokens as u128 * x as u128 / y as u128).min(u64::MAX as u128) as u64
}

fn div_ceil(a: u128, b: u128) -> u128 {
    if b == 0 {
        return 0;
    }
    (a + b - 1) / b
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn launch_buy_matches_pump() {
        // pump.fun launch reserves: 30 SOL virtual, 1,073,000,000 tokens.
        let (mut x, mut y) = (30_000_000_000u64, 1_073_000_000_000_000u64);
        let out = buy(&mut x, &mut y, 1_000_000_000);
        // 1 SOL at launch buys about 34.6 M tokens.
        assert!(out > 34_000_000_000_000 && out < 35_000_000_000_000, "{out}");
        let back = sell(&mut x, &mut y, out);
        assert!(back <= 1_000_000_000 && back > 999_999_990, "{back}");
    }
}
