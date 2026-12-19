pub const ANALYZER_REVISION: u64 = 9;

use serde_json::{json, Value};
use std::collections::BTreeMap;

#[derive(Clone, Copy, Debug)]
pub struct RecommendationSettings {
    pub min_samples_per_play: usize,
    pub min_coverage: f64,
    pub min_plays: usize,
    pub min_stops_per_play: usize,
    pub min_total_stops: usize,
    pub min_direction_share: f64,
    pub min_play_agreement: f64,
    pub use_measured_resize: bool,
}

impl Default for RecommendationSettings {
    fn default() -> Self {
        Self { min_samples_per_play: 5, min_coverage: 0.40, min_plays: 3,
            min_stops_per_play: 5, min_total_stops: 30,
            min_direction_share: 0.60, min_play_agreement: 0.75, use_measured_resize: true }
    }
}

impl RecommendationSettings {
    pub fn from_value(value: &Value) -> Self {
        let defaults = Self::default();
        let count = |key: &str, fallback: usize, min: usize, max: usize| {
            value[key].as_u64().map(|n| n as usize).unwrap_or(fallback).clamp(min, max)
        };
        let share = |key: &str, fallback: f64, min: f64, max: f64| {
            value[key].as_f64().filter(|n| n.is_finite()).unwrap_or(fallback).clamp(min, max)
        };
        Self {
            min_samples_per_play: count("minSamplesPerPlay", defaults.min_samples_per_play, 1, 100),
            min_coverage: share("minCoverage", defaults.min_coverage, 0.05, 0.95),
            min_plays: count("minPlays", defaults.min_plays, 1, 50),
            min_stops_per_play: count("minStopsPerPlay", defaults.min_stops_per_play, 1, 1000),
            min_total_stops: count("minTotalStops", defaults.min_total_stops, 1, 5000),
            min_direction_share: share("minDirectionShare", defaults.min_direction_share, 0.50, 0.95),
            min_play_agreement: share("minPlayAgreement", defaults.min_play_agreement, 0.50, 1.0),
            use_measured_resize: value["useMeasuredResize"].as_bool().unwrap_or(defaults.use_measured_resize),
        }
    }
}

fn num(row: &Value, key: &str) -> f64 {
    row[key].as_f64().unwrap_or(f64::NAN)
}
fn median(mut values: Vec<f64>) -> Option<f64> {
    values.retain(|v| v.is_finite());
    if values.is_empty() {
        return None;
    }
    values.sort_by(f64::total_cmp);
    let mid = values.len() / 2;
    Some(if values.len() % 2 == 0 {
        (values[mid - 1] + values[mid]) / 2.0
    } else {
        values[mid]
    })
}
fn client_group(row: &Value) -> Option<&'static str> {
    match row["client"].as_str()? {
        "stable" | "osu!stable" => Some("osu!stable"),
        "lazer" | "osu!lazer" => Some("osu!lazer"),
        "imported" if row["origin"] == "import" => Some("imported"),
        _ => None,
    }
}

/// A deliberately conservative recommendation: repeated comparable plays are
/// used to estimate an area scale from cursor travel and signed landing error.
pub fn make_recommendation(history: &[Value]) -> Value {
    make_recommendation_with_settings(history, RecommendationSettings::default())
}

pub fn make_recommendation_with_settings(history: &[Value], settings: RecommendationSettings) -> Value {
    let eligible: Vec<&Value> = history
        .iter()
        .filter(|r| {
            r["analyzerRevision"].as_u64() == Some(ANALYZER_REVISION)
                && r["mode"].as_i64().unwrap_or(0) == 0
                && r["area"].is_object()
                && !r["areaKey"].as_str().unwrap_or("").is_empty()
                && num(&r["recommendationMetrics"], "samples") >= settings.min_samples_per_play as f64
                && num(&r["recommendationMetrics"], "coverage") >= settings.min_coverage
                && num(&r["recommendationMetrics"], "overshoots").is_finite()
                && num(&r["recommendationMetrics"], "undershoots").is_finite()
                && (!settings.use_measured_resize || num(&r["recommendationMetrics"], "medianAreaScaleFactor").is_finite())
                && client_group(r).is_some()
        })
        .collect();
    let mut groups: BTreeMap<String, Vec<&Value>> = BTreeMap::new();
    for r in &eligible {
        let player = r["playerName"].as_str().unwrap_or("").trim().to_lowercase();
        if player.is_empty() || player == "unknown player" {
            continue;
        }
        let key = format!(
            "{}|{}|{}|{}",
            r["origin"] == "import",
            player,
            client_group(r).unwrap_or(""),
            r["areaKey"].as_str().unwrap_or("")
        );
        groups.entry(key).or_default().push(r);
    }
    let mut best: Option<(usize, Vec<&Value>, bool, usize)> = None;
    let mut strongest_near: Option<(usize, usize, bool, f64, f64)> = None;
    let mut conflicting = false;
    for rows in groups.values() {
        let plays: Vec<_> = rows
            .iter()
            .copied()
            .filter(|r| {
                num(&r["recommendationMetrics"], "overshoots") + num(&r["recommendationMetrics"], "undershoots") >= settings.min_stops_per_play as f64
                    && num(&r["recommendationMetrics"], "medianSignedLandingErrorRadii").is_finite()
            })
            .collect();
        let stops: usize = plays
            .iter()
            .map(|r| (num(&r["recommendationMetrics"], "overshoots") + num(&r["recommendationMetrics"], "undershoots")) as usize)
            .sum();
        let Some(over_share) = median(
            plays
                .iter()
                .map(|r| num(&r["recommendationMetrics"], "overshoots") / (num(&r["recommendationMetrics"], "overshoots") + num(&r["recommendationMetrics"], "undershoots")))
                .collect(),
        ) else {
            continue;
        };
        if (over_share - 0.5).abs() < 1e-10 {
            conflicting = true;
            continue;
        }
        let over = over_share > 0.5;
        if settings.use_measured_resize {
            let Some(area_scale) = median(plays.iter().map(|r| num(&r["recommendationMetrics"], "medianAreaScaleFactor")).collect()) else {
                continue;
            };
            if (over && area_scale <= 1.0) || (!over && area_scale >= 1.0) {
                conflicting = true;
                continue;
            }
        }
        let agreement = plays
            .iter()
            .filter(|r| {
                if over {
                    num(&r["recommendationMetrics"], "overshoots") > num(&r["recommendationMetrics"], "undershoots")
                } else {
                    num(&r["recommendationMetrics"], "undershoots") > num(&r["recommendationMetrics"], "overshoots")
                }
            })
            .count();
        let agreement_share = agreement as f64 / plays.len().max(1) as f64;
        if strongest_near.as_ref().is_none_or(|candidate| stops > candidate.0) {
            let direction_share = if over { over_share } else { 1.0 - over_share };
            strongest_near = Some((stops, plays.len(), over, direction_share, agreement_share));
        }
        if plays.len() < settings.min_plays
            || stops < settings.min_total_stops
            || over_share.max(1.0 - over_share) < settings.min_direction_share
            || agreement_share < settings.min_play_agreement
        {
            continue;
        }
        if best.as_ref().is_none_or(|b| stops > b.0) {
            best = Some((stops, plays, over, agreement));
        }
    }
    let directional: Vec<&Value> = eligible
        .iter()
        .copied()
        .filter(|r| {
            let stops = num(&r["recommendationMetrics"], "overshoots") + num(&r["recommendationMetrics"], "undershoots");
            stops >= settings.min_stops_per_play as f64 && num(&r["recommendationMetrics"], "medianSignedLandingErrorRadii").is_finite()
        })
        .collect();
    let directional_stops: usize = directional
        .iter()
        .map(|r| (num(&r["recommendationMetrics"], "overshoots") + num(&r["recommendationMetrics"], "undershoots")) as usize)
        .sum();
    let needs_reinspection = history
        .iter()
        .filter(|r| {
            r["area"].is_object()
                && (r["analyzerRevision"].as_u64() != Some(ANALYZER_REVISION)
                    || !r["recommendationMetrics"].is_object())
        })
        .count();
    let (near_stops, near_plays, near_over, near_share, near_agreement) = strongest_near
        .map(|(stops, plays, over, share, agreement)| (stops, plays, over, share, agreement))
        .unwrap_or((0, 0, false, 0.0, 0.0));
    let evidence = json!({"inspected":history.len(),"tagged":history.iter().filter(|r|r["area"].is_object()).count(),"eligible":eligible.len(),"directionalPlays":directional.len(),"directionalStops":directional_stops,"comparableGroups":groups.len(),"needsReinspection":needs_reinspection,"closestDirectionalPlays":near_plays,"closestDirectionalStops":near_stops,"closestDirection":if near_over{"overaim"}else{"underaim"},"closestDirectionShare":near_share,"closestPlayAgreement":near_agreement,"thresholds":{"minSamplesPerPlay":settings.min_samples_per_play,"minCoverage":settings.min_coverage,"minPlays":settings.min_plays,"minStopsPerPlay":settings.min_stops_per_play,"minTotalStops":settings.min_total_stops,"minDirectionShare":settings.min_direction_share,"minPlayAgreement":settings.min_play_agreement}});
    let Some((stops, rows, over, _)) = best else {
        let message = if needs_reinspection > 0 && directional.len() < settings.min_plays {
            format!("{} inspected plays still need a fresh cursor-stop inspection.", needs_reinspection)
        } else if directional.len() < settings.min_plays || directional_stops < settings.min_total_stops {
            format!("{} plays have measurable cursor stops. One player, client, and area need at least {} plays and {} directional stops.", directional.len(), settings.min_plays, settings.min_total_stops)
        } else if near_plays > 0 && (near_plays < settings.min_plays || near_stops < settings.min_total_stops) {
            format!("The largest setup has {near_plays} plays and {near_stops} stops. One player, client and area need {} plays and {} stops.", settings.min_plays, settings.min_total_stops)
        } else if near_plays > 0 {
            format!("Across the closest matching setup, {} plays and {} stops lean {} ({:.1}% directional share; {:.1}% of plays agree). Your settings require at least {:.0}% direction share and {:.0}% play agreement.", near_plays, near_stops, if near_over { "overaim" } else { "underaim" }, near_share * 100.0, near_agreement * 100.0, settings.min_direction_share * 100.0, settings.min_play_agreement * 100.0)
        } else {
            if conflicting { "No clear resize direction. The stop counts are tied or disagree with measured travel.".to_owned() }
            else { "No comparable plays with a known player yet.".to_owned() }
        };
        return json!({"status":"insufficient-evidence","message":message,"evidence":evidence,"stats":[]});
    };
    let area = &rows[0]["area"];
    let raw_adjustment = if settings.use_measured_resize {
        let Some(measured_factor) = median(rows.iter().map(|r| num(&r["recommendationMetrics"], "medianAreaScaleFactor")).collect()) else {
            return json!({"status":"insufficient-evidence","message":"Reinspect these plays to measure how far the cursor traveled before each stop.","evidence":evidence,"stats":[]});
        };
        if (over && measured_factor <= 1.0) || (!over && measured_factor >= 1.0) {
            return json!({"status":"insufficient-evidence","message":"The measured cursor travel does not support a reliable area-size change yet.","evidence":evidence,"stats":[]});
        }
        (measured_factor - 1.0) * 100.0
    } else if over { 5.0 } else { -5.0 };
    // Keep measured experiments within a cautious range when a short approach
    // makes the per-play scale estimate unusually large.
    let adjustment_percent = if settings.use_measured_resize { raw_adjustment.clamp(-20.0, 20.0) } else { raw_adjustment };
    let factor = if adjustment_percent.abs() < 0.5 { 1.0 } else { 1.0 + adjustment_percent / 100.0 };
    if let Some(sensitivity) = area["sensitivity"].as_f64().filter(|_| area["device"] == "mouse") {
        let suggested = sensitivity / factor;
        if !suggested.is_finite() || suggested <= 0.0 {
            return json!({"status":"insufficient-evidence","message":"The suggested sensitivity is out of range.","evidence":evidence,"stats":[]});
        }
        let (status, message) = if factor == 1.0 {
            ("balanced", "Your current sensitivity looks close to balanced.".to_owned())
        } else {
            ("trial", format!("Try {suggested:.5}? osu! sensitivity."))
        };
        let direction = if over { "overaim" } else { "under-aim" };
        let reason = format!("Measured {direction} across {} plays and {stops} directional stops.", rows.len());
        return json!({"status":status,"suggestedSensitivity":suggested,"baseline":area,"message":message,"reason":reason,"evidence":evidence,"stats":[]});
    }
    let (Some(width), Some(height)) = (area["width"].as_f64(), area["height"].as_f64()) else {
        return json!({"status":"insufficient-evidence","message":"Area dimensions are missing.","evidence":evidence,"stats":[]});
    };
    let w = (width * factor * 100.0).round() / 100.0;
    let h = (height * factor * 100.0).round() / 100.0;
    let direction = if over { "overaim" } else { "under-aim" };
    let change = if adjustment_percent > 0.0 { "increase" } else { "decrease" };
    let status = if adjustment_percent.abs() < 0.5 { "balanced" } else { "trial" };
    let message = if status == "balanced" {
        "Your current area looks close to balanced.".to_owned()
    } else {
        format!("Try {w} × {h} mm ({change} area by {:.1}%).", adjustment_percent.abs())
    };
    let cap_note = if (raw_adjustment - adjustment_percent).abs() >= 0.05 {
        format!(" The raw estimate was {raw_adjustment:+.1}%, capped to a 20% experiment for safety.")
    } else { String::new() };
    let reason = if settings.use_measured_resize {
        format!("Measured {direction} across {} plays and {stops} directional stops. Cursor travel and signed stop distance estimate a {raw_adjustment:+.1}% area change; both dimensions keep the same aspect ratio.{cap_note}", rows.len())
    } else {
        format!("Measured {direction} across {} plays and {stops} directional stops. The fixed 5% rule changes both dimensions by 5%; overaim chooses a larger area and under-aim chooses a smaller one, regardless of miss distance.", rows.len())
    };
    json!({"status":status,"suggestedArea":{"width":w,"height":h},"baseline":area,"adjustmentPercent":adjustment_percent,"message":message,"reason":reason,"evidence":evidence,"stats":[]})
}

#[cfg(test)]
mod tests {
    use super::*;

    fn overaim_plays(count: usize) -> Vec<Value> {
        (0..count).map(|_| json!({
            "origin":"local", "mode":0, "client":"stable", "playerName":"Player",
            "area":{"width":55.3,"height":31.106249}, "areaKey":"55.3x31.106249",
            "analyzerRevision":ANALYZER_REVISION,
            "recommendationMetrics":{"samples":100, "coverage":0.8,
            "overshoots":10, "undershoots":0, "medianSignedLandingErrorRadii":0.4,
            "medianAreaScaleFactor":1.04}
        })).collect()
    }

    #[test]
    fn comparison_thresholds_change_area_eligibility() {
        let rows = overaim_plays(3);
        assert_eq!(make_recommendation(&rows)["status"], "trial");
        let settings = RecommendationSettings::from_value(&json!({"minTotalStops":31}));
        assert_eq!(make_recommendation_with_settings(&rows, settings)["status"], "insufficient-evidence");
    }

    #[test]
    fn imported_settings_and_direction() {
        let mut rows = overaim_plays(2);
        for row in &mut rows {
            row["origin"] = json!("import");
            row["client"] = json!("imported");
        }
        let settings = RecommendationSettings::from_value(&json!({"minPlays":2,"minTotalStops":20,"useMeasuredResize":false}));
        assert_eq!(make_recommendation_with_settings(&rows, settings)["adjustmentPercent"], 5.0);
        rows[0]["recommendationMetrics"]["undershoots"] = json!(10);
        rows[1]["recommendationMetrics"]["undershoots"] = json!(10);
        assert_eq!(make_recommendation_with_settings(&rows, settings)["status"], "insufficient-evidence");
    }

    #[test]
    fn older_records_and_raw_direction_counts_cannot_influence_recommendations() {
        let mut rows = overaim_plays(3);
        for row in &mut rows {
            row["overshoots"] = json!(500);
            row["medianAreaScaleFactor"] = json!(1.30);
        }
        let adjustment = make_recommendation(&rows)["adjustmentPercent"].as_f64().unwrap();
        assert!((adjustment - 4.0).abs() < 1e-8);
        rows[0]["analyzerRevision"] = json!(ANALYZER_REVISION - 1);
        assert_eq!(make_recommendation(&rows)["status"], "insufficient-evidence");
        assert_eq!(make_recommendation(&rows)["evidence"]["needsReinspection"], 1);
    }

    #[test]
    fn mouse_sensitivity_inverts_the_area_scale() {
        let mut rows = overaim_plays(3);
        for row in &mut rows {
            row["area"] = json!({"device":"mouse","sensitivity":1.25});
            row["areaKey"] = json!("mouse:1.25");
        }
        let result = make_recommendation(&rows);
        assert_eq!(result["status"], "trial");
        assert!((result["suggestedSensitivity"].as_f64().unwrap() - 1.25 / 1.04).abs() < 1e-10);
    }

    #[test]
    fn comparison_settings_are_bounded() {
        let settings = RecommendationSettings::from_value(&json!({"minCoverage":4.0,"minDirectionShare":1.0,"minPlays":0}));
        assert_eq!(settings.min_coverage, 0.95);
        assert_eq!(settings.min_direction_share, 0.95);
        assert_eq!(settings.min_plays, 1);
    }
}
