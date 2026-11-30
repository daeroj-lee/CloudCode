use crate::execution::Result;
use serde::{Deserialize, Serialize};
#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Display {
    pub area: Rect,
    pub scale: f64,
}
impl Rect {
    fn valid(&self) -> bool {
        [self.x, self.y, self.width, self.height]
            .iter()
            .all(|v| v.is_finite())
            && self.x.abs() <= 100000.
            && self.y.abs() <= 100000.
            && self.width > 0.
            && self.height > 0.
    }
}
pub fn displays(window: &tauri::WebviewWindow) -> Result<Vec<Display>> {
    let monitors = window
        .available_monitors()
        .map_err(|_| "Cannot inspect displays.")?;
    let values = monitors
        .iter()
        .map(|m| {
            let a = m.work_area();
            let scale = m.scale_factor();
            Display {
                area: Rect {
                    x: f64::from(a.position.x) / scale,
                    y: f64::from(a.position.y) / scale,
                    width: f64::from(a.size.width) / scale,
                    height: f64::from(a.size.height) / scale,
                },
                scale,
            }
        })
        .filter(|m| m.area.valid() && m.scale.is_finite() && m.scale > 0. && m.scale <= 8.)
        .collect::<Vec<_>>();
    if values.is_empty() {
        return Err("No usable display work area is available.".into());
    }
    Ok(values)
}
fn distance(rect: Rect, x: f64, y: f64) -> f64 {
    let dx = (rect.x - x).max(0.).max(x - rect.x - rect.width);
    let dy = (rect.y - y).max(0.).max(y - rect.y - rect.height);
    dx * dx + dy * dy
}
pub fn fit(bounds: Rect, monitors: &[Display]) -> Result<(Rect, f64)> {
    if !bounds.valid() || bounds.width > 1100. || bounds.height > 1000. {
        return Err("Companion bounds outside limits.".into());
    }
    let monitor = monitors
        .iter()
        .filter(|m| m.area.valid() && m.scale.is_finite() && m.scale > 0. && m.scale <= 8.)
        .min_by(|a, b| {
            distance(
                a.area,
                bounds.x + bounds.width / 2.,
                bounds.y + bounds.height / 2.,
            )
            .total_cmp(&distance(
                b.area,
                bounds.x + bounds.width / 2.,
                bounds.y + bounds.height / 2.,
            ))
        })
        .ok_or("No usable monitor.")?;
    let a = monitor.area;
    let width = bounds.width.min(a.width);
    let height = bounds.height.min(a.height);
    Ok((
        Rect {
            x: bounds.x.clamp(a.x, a.x + a.width - width),
            y: bounds.y.clamp(a.y, a.y + a.height - height),
            width,
            height,
        },
        monitor.scale,
    ))
}
pub fn apply(window: &tauri::WebviewWindow, bounds: Rect, hits: &[Rect]) -> Result<()> {
    let (bounds, scale) = fit(bounds, &displays(window)?)?;
    if hits.is_empty()
        || hits.len() > 2
        || hits
            .iter()
            .any(|r| !r.valid() || r.x < 0. || r.y < 0. || r.width > 1100. || r.height > 1000.)
    {
        return Err("Invalid companion interactive regions.".into());
    }
    window
        .set_position(tauri::PhysicalPosition::new(
            (bounds.x * scale).round() as i32,
            (bounds.y * scale).round() as i32,
        ))
        .map_err(|_| "Cannot position companion.")?;
    window
        .set_size(tauri::PhysicalSize::new(
            (bounds.width * scale).round() as u32,
            (bounds.height * scale).round() as u32,
        ))
        .map_err(|_| "Cannot size companion.")?;
    region(window, hits, bounds.width, bounds.height, scale)
}
#[cfg(windows)]
fn region(
    window: &tauri::WebviewWindow,
    hits: &[Rect],
    width: f64,
    height: f64,
    scale: f64,
) -> Result<()> {
    use windows_sys::Win32::Graphics::Gdi::*;
    let hwnd = window
        .hwnd()
        .map_err(|_| "Companion window handle unavailable.")?;
    let combined = build_region(hits, width, height, scale)?;
    unsafe {
        if SetWindowRgn(hwnd.0 as _, combined, 1) == 0 {
            DeleteObject(combined);
            return Err("Cannot set companion click-through region.".into());
        }
    }
    Ok(())
}
#[cfg(windows)]
fn build_region(
    hits: &[Rect],
    width: f64,
    height: f64,
    scale: f64,
) -> Result<windows_sys::Win32::Graphics::Gdi::HRGN> {
    use windows_sys::Win32::Graphics::Gdi::*;
    unsafe {
        let combined = CreateRectRgn(0, 0, 0, 0);
        if combined.is_null() {
            return Err("Cannot allocate companion hit region.".into());
        }
        for r in hits {
            let left = (r.x.min(width) * scale).floor() as i32;
            let top = (r.y.min(height) * scale).floor() as i32;
            let right = ((r.x + r.width).min(width) * scale).ceil() as i32;
            let bottom = ((r.y + r.height).min(height) * scale).ceil() as i32;
            let part = CreateRectRgn(left, top, right, bottom);
            if part.is_null() {
                DeleteObject(combined);
                return Err("Cannot create companion hit region.".into());
            }
            let status = CombineRgn(combined, combined, part, RGN_OR);
            DeleteObject(part);
            if status == 0 {
                DeleteObject(combined);
                return Err("Cannot combine companion hit regions.".into());
            }
        }
        Ok(combined)
    }
}
#[cfg(not(windows))]
fn region(
    _window: &tauri::WebviewWindow,
    _hits: &[Rect],
    _width: f64,
    _height: f64,
    _scale: f64,
) -> Result<()> {
    Err("Native region click-through is currently implemented for Windows only.".into())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(windows)]
    #[test]
    fn native_regions_preserve_pet_chat_and_exclude_padding_at_all_dpi_scales() {
        use windows_sys::Win32::Graphics::Gdi::*;
        let hits = [
            Rect {
                x: 10.,
                y: 10.,
                width: 50.,
                height: 50.,
            },
            Rect {
                x: 100.,
                y: 10.,
                width: 150.,
                height: 100.,
            },
        ];
        for scale in [1., 1.25, 1.5, 1.75, 2., 2.5, 3.] {
            let region = build_region(&hits, 300., 150., scale).unwrap();
            unsafe {
                for (x, y, inside) in [
                    (20., 20., true),
                    (120., 20., true),
                    (0., 0., false),
                    (80., 20., false),
                    (280., 120., false),
                ] {
                    assert_eq!(
                        PtInRegion(region, (x * scale) as i32, (y * scale) as i32) != 0,
                        inside,
                        "scale {scale}, point {x},{y}"
                    );
                }
                DeleteObject(region);
            }
        }
    }
    #[test]
    fn negative_monitor_and_mixed_dpi_placement() {
        let monitors = vec![
            Display {
                area: Rect {
                    x: -1280.,
                    y: 0.,
                    width: 1280.,
                    height: 720.,
                },
                scale: 1.5,
            },
            Display {
                area: Rect {
                    x: 0.,
                    y: 0.,
                    width: 1920.,
                    height: 1040.,
                },
                scale: 1.,
            },
        ];
        let (b, s) = fit(
            Rect {
                x: -1400.,
                y: 650.,
                width: 150.,
                height: 200.,
            },
            &monitors,
        )
        .unwrap();
        assert_eq!(s, 1.5);
        assert_eq!(b.x, -1280.);
        assert_eq!(b.y, 520.);
        assert_eq!((b.x * s) as i32, -1920);
    }
    #[test]
    fn unplugged_monitor_and_small_work_area_recover() {
        let displays = vec![Display {
            area: Rect {
                x: 0.,
                y: 0.,
                width: 800.,
                height: 600.,
            },
            scale: 2.,
        }];
        let (b, s) = fit(
            Rect {
                x: 3000.,
                y: 2000.,
                width: 1000.,
                height: 900.,
            },
            &displays,
        )
        .unwrap();
        assert_eq!(b.width, 800.);
        assert_eq!(b.height, 600.);
        assert_eq!(b.x, 0.);
        assert_eq!(s, 2.);
    }
    #[test]
    fn nonfinite_geometry_fails_closed() {
        assert!(fit(
            Rect {
                x: f64::NAN,
                y: 0.,
                width: 100.,
                height: 100.
            },
            &[]
        )
        .is_err());
    }
}
