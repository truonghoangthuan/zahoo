use zeroize::Zeroizing;

use crate::commands::AppError;

pub fn sanitize_download_filename(raw: &str) -> String {
    let base = raw
        .trim()
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("attachment");
    let cleaned: String = base
        .chars()
        .map(|c| {
            if matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*')
                || c.is_control()
            {
                '_'
            } else {
                c
            }
        })
        .collect();
    let trimmed = cleaned.trim_matches(['.', ' ']);
    if trimmed.is_empty() {
        "attachment".to_string()
    } else {
        trimmed.to_string()
    }
}

pub const MAX_CLIPBOARD_IMAGE_EDGE: u32 = 16_384;
pub const MAX_CLIPBOARD_IMAGE_PIXELS: u64 = 64_000_000;

pub fn validate_wic_dimensions(width: u32, height: u32) -> Result<usize, AppError> {
    if width == 0 || height == 0 {
        return Err(AppError::new("CLIPBOARD_ERROR", "Image has zero dimensions."));
    }
    if width > MAX_CLIPBOARD_IMAGE_EDGE || height > MAX_CLIPBOARD_IMAGE_EDGE {
        return Err(AppError::new(
            "CLIPBOARD_ERROR",
            "Image dimensions exceed maximum allowed size.",
        ));
    }
    let pixels = (width as u64)
        .checked_mul(height as u64)
        .ok_or_else(|| AppError::new("CLIPBOARD_ERROR", "Image pixel count overflow."))?;
    if pixels > MAX_CLIPBOARD_IMAGE_PIXELS {
        return Err(AppError::new(
            "CLIPBOARD_ERROR",
            "Image pixel count exceeds maximum allowed limit.",
        ));
    }
    let byte_len = pixels
        .checked_mul(4)
        .ok_or_else(|| AppError::new("CLIPBOARD_ERROR", "Image size overflow."))?;
    usize::try_from(byte_len).map_err(|_| AppError::new("CLIPBOARD_ERROR", "Image size overflow."))
}

/// Encodes a top-down 32-bit BGRA pixel buffer into a standard Windows bottom-up `CF_DIB` buffer
/// (`BITMAPINFOHEADER` + uncompressed BGRA pixels). Zeroized automatically when dropped.
pub fn encode_bgra_as_dib(width: u32, height: u32, top_down_bgra: &[u8]) -> Result<Zeroizing<Vec<u8>>, AppError> {
    let w = i32::try_from(width).map_err(|_| AppError::new("CLIPBOARD_ERROR", "Image width overflow"))?;
    let h = i32::try_from(height).map_err(|_| AppError::new("CLIPBOARD_ERROR", "Image height overflow"))?;
    if width == 0 || height == 0 {
        return Err(AppError::new("CLIPBOARD_ERROR", "Image has zero dimensions"));
    }
    let row_bytes = (width as usize)
        .checked_mul(4)
        .ok_or_else(|| AppError::new("CLIPBOARD_ERROR", "Image row overflow"))?;
    let expected = row_bytes
        .checked_mul(height as usize)
        .ok_or_else(|| AppError::new("CLIPBOARD_ERROR", "Image buffer overflow"))?;
    if top_down_bgra.len() != expected {
        return Err(AppError::new("CLIPBOARD_ERROR", "Invalid BGRA pixel buffer length"));
    }

    const HEADER_SIZE: usize = 40;
    let mut dib = Zeroizing::new(Vec::with_capacity(HEADER_SIZE + expected));
    // BITMAPINFOHEADER (40 bytes, little-endian)
    dib.extend_from_slice(&(HEADER_SIZE as u32).to_le_bytes()); // biSize
    dib.extend_from_slice(&w.to_le_bytes()); // biWidth
    dib.extend_from_slice(&h.to_le_bytes()); // biHeight (>0 = bottom-up DIB)
    dib.extend_from_slice(&1u16.to_le_bytes()); // biPlanes
    dib.extend_from_slice(&32u16.to_le_bytes()); // biBitCount
    dib.extend_from_slice(&0u32.to_le_bytes()); // biCompression = BI_RGB
    dib.extend_from_slice(&(expected as u32).to_le_bytes()); // biSizeImage
    dib.extend_from_slice(&0i32.to_le_bytes()); // biXPelsPerMeter
    dib.extend_from_slice(&0i32.to_le_bytes()); // biYPelsPerMeter
    dib.extend_from_slice(&0u32.to_le_bytes()); // biClrUsed
    dib.extend_from_slice(&0u32.to_le_bytes()); // biClrImportant

    for y in (0..height as usize).rev() {
        let start = y * row_bytes;
        dib.extend_from_slice(&top_down_bgra[start..start + row_bytes]);
    }
    Ok(dib)
}

#[cfg(windows)]
pub fn copy_image_bytes(mime_type: &str, bytes: &[u8]) -> Result<(), AppError> {
    use std::ffi::c_void;
    use windows::core::w;
    use windows::Win32::Foundation::{BOOL, GlobalFree, HWND};
    use windows::Win32::Graphics::Imaging::{
        CLSID_WICImagingFactory, GUID_WICPixelFormat32bppBGRA, IWICBitmapDecoder,
        IWICFormatConverter, IWICImagingFactory, WICBitmapDitherTypeNone,
        WICBitmapPaletteTypeCustom, WICDecodeMetadataCacheOnLoad,
    };
    use windows::Win32::System::Com::StructuredStorage::CreateStreamOnHGlobal;
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER,
        COINIT_APARTMENTTHREADED,
    };
    use windows::Win32::System::DataExchange::{
        CloseClipboard, EmptyClipboard, OpenClipboard, RegisterClipboardFormatW, SetClipboardData,
    };
    use windows::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE};
    use windows::Win32::System::Ole::CF_DIB;

    fn copy_to_hglobal(data: &[u8]) -> Result<windows::Win32::Foundation::HGLOBAL, AppError> {
        unsafe {
            let hmem = GlobalAlloc(GMEM_MOVEABLE, data.len())
                .map_err(|_| AppError::new("CLIPBOARD_ERROR", "Failed allocating clipboard memory."))?;
            let ptr = GlobalLock(hmem);
            if ptr.is_null() {
                let _ = GlobalFree(hmem);
                return Err(AppError::new("CLIPBOARD_ERROR", "Failed locking clipboard memory."));
            }
            std::ptr::copy_nonoverlapping(data.as_ptr(), ptr as *mut u8, data.len());
            let _ = GlobalUnlock(hmem);
            Ok(hmem)
        }
    }

    unsafe {
        let hr = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
        let should_uninit = hr.is_ok();

        let result = (|| -> Result<(), AppError> {
            let factory: IWICImagingFactory = CoCreateInstance(
                &CLSID_WICImagingFactory,
                None,
                CLSCTX_INPROC_SERVER,
            )
            .map_err(|_| AppError::new("CLIPBOARD_ERROR", "Failed initializing Windows Imaging."))?;

            let stream_hmem = copy_to_hglobal(bytes)?;
            let stream = match CreateStreamOnHGlobal(stream_hmem, BOOL(1)) {
                Ok(s) => s,
                Err(_) => {
                    let _ = GlobalFree(stream_hmem);
                    return Err(AppError::new("CLIPBOARD_ERROR", "Failed creating image stream."));
                }
            };

            let decoder: IWICBitmapDecoder = factory
                .CreateDecoderFromStream(&stream, std::ptr::null(), WICDecodeMetadataCacheOnLoad)
                .map_err(|_| AppError::new("CLIPBOARD_ERROR", "Unsupported or corrupt image data."))?;

            let frame = decoder
                .GetFrame(0)
                .map_err(|_| AppError::new("CLIPBOARD_ERROR", "Missing image frame."))?;

            let converter: IWICFormatConverter = factory
                .CreateFormatConverter()
                .map_err(|_| AppError::new("CLIPBOARD_ERROR", "Failed creating pixel converter."))?;
            converter
                .Initialize(
                    &frame,
                    &GUID_WICPixelFormat32bppBGRA,
                    WICBitmapDitherTypeNone,
                    None,
                    0.0,
                    WICBitmapPaletteTypeCustom,
                )
                .map_err(|_| AppError::new("CLIPBOARD_ERROR", "Failed converting image to BGRA."))?;

            let mut width = 0u32;
            let mut height = 0u32;
            converter
                .GetSize(&mut width, &mut height)
                .map_err(|_| AppError::new("CLIPBOARD_ERROR", "Failed reading image size."))?;

            let buf_len = validate_wic_dimensions(width, height)?;
            let stride = width
                .checked_mul(4)
                .ok_or_else(|| AppError::new("CLIPBOARD_ERROR", "Image stride overflow."))?;

            let mut bgra = Zeroizing::new(vec![0u8; buf_len]);
            converter
                .CopyPixels(std::ptr::null(), stride, &mut bgra)
                .map_err(|_| AppError::new("CLIPBOARD_ERROR", "Failed decoding image pixels."))?;

            let dib = encode_bgra_as_dib(width, height, &bgra)?;

            OpenClipboard(HWND::default())
                .map_err(|_| AppError::new("CLIPBOARD_ERROR", "Unable to open Windows clipboard."))?;
            let set_res = (|| -> Result<(), AppError> {
                EmptyClipboard()
                    .map_err(|_| AppError::new("CLIPBOARD_ERROR", "Unable to clear clipboard."))?;

                let dib_hmem = copy_to_hglobal(&dib)?;
                if SetClipboardData(
                    CF_DIB.0 as u32,
                    windows::Win32::Foundation::HANDLE(dib_hmem.0 as *mut c_void),
                )
                .is_err()
                {
                    let _ = GlobalFree(dib_hmem);
                    return Err(AppError::new("CLIPBOARD_ERROR", "Failed placing DIB on clipboard."));
                }

                if mime_type == "image/png" {
                    let png_fmt = RegisterClipboardFormatW(w!("PNG"));
                    if png_fmt != 0 {
                        if let Ok(png_hmem) = copy_to_hglobal(bytes) {
                            if SetClipboardData(
                                png_fmt,
                                windows::Win32::Foundation::HANDLE(png_hmem.0 as *mut c_void),
                            )
                            .is_err()
                            {
                                let _ = GlobalFree(png_hmem);
                            }
                        }
                    }
                }
                Ok(())
            })();
            let _ = CloseClipboard();
            set_res
        })();

        if should_uninit {
            CoUninitialize();
        }
        result
    }
}

#[cfg(not(windows))]
pub fn copy_image_bytes(_mime_type: &str, _bytes: &[u8]) -> Result<(), AppError> {
    Err(AppError::new(
        "UNSUPPORTED_PLATFORM",
        "Native image clipboard copy is supported only on Windows.",
    ))
}

#[cfg(windows)]
pub fn generate_image_thumbnail_data_url(bytes: &[u8], max_edge: u32) -> Option<String> {
    use base64::{engine::general_purpose::STANDARD as B64, Engine};
    use windows::Win32::Foundation::{BOOL, GlobalFree, HGLOBAL};
    use windows::Win32::Graphics::Imaging::{
        CLSID_WICImagingFactory, GUID_ContainerFormatPng, IWICBitmapDecoder, IWICBitmapSource,
        IWICImagingFactory, WICBitmapEncoderNoCache, WICBitmapInterpolationModeFant,
        WICDecodeMetadataCacheOnLoad,
    };
    use windows::Win32::System::Com::StructuredStorage::{
        CreateStreamOnHGlobal, GetHGlobalFromStream,
    };
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER,
        COINIT_APARTMENTTHREADED, STATFLAG_NONAME, STATSTG, STREAM_SEEK_SET,
    };
    use windows::Win32::System::Memory::{
        GlobalAlloc, GlobalLock, GlobalSize, GlobalUnlock, GMEM_MOVEABLE,
    };

    if bytes.is_empty() || max_edge == 0 {
        return None;
    }

    unsafe {
        let hr = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
        let should_uninit = hr.is_ok();

        let result = (|| -> Option<String> {
            let factory: IWICImagingFactory = CoCreateInstance(
                &CLSID_WICImagingFactory,
                None,
                CLSCTX_INPROC_SERVER,
            )
            .ok()?;

            let in_hmem = GlobalAlloc(GMEM_MOVEABLE, bytes.len()).ok()?;
            let in_ptr = GlobalLock(in_hmem);
            if in_ptr.is_null() {
                let _ = GlobalFree(in_hmem);
                return None;
            }
            std::ptr::copy_nonoverlapping(bytes.as_ptr(), in_ptr as *mut u8, bytes.len());
            let _ = GlobalUnlock(in_hmem);

            let in_stream = match CreateStreamOnHGlobal(in_hmem, BOOL(1)) {
                Ok(s) => s,
                Err(_) => {
                    let _ = GlobalFree(in_hmem);
                    return None;
                }
            };

            let decoder: IWICBitmapDecoder = factory
                .CreateDecoderFromStream(&in_stream, std::ptr::null(), WICDecodeMetadataCacheOnLoad)
                .ok()?;
            let frame = decoder.GetFrame(0).ok()?;

            let mut width = 0u32;
            let mut height = 0u32;
            frame.GetSize(&mut width, &mut height).ok()?;
            if width == 0 || height == 0 {
                return None;
            }

            let (tw, th) = if width <= max_edge && height <= max_edge {
                (width, height)
            } else if width >= height {
                let scaled_h = ((height as u64 * max_edge as u64) / width as u64).max(1) as u32;
                (max_edge, scaled_h)
            } else {
                let scaled_w = ((width as u64 * max_edge as u64) / height as u64).max(1) as u32;
                (scaled_w, max_edge)
            };

            let source: IWICBitmapSource = if tw != width || th != height {
                let scaler = factory.CreateBitmapScaler().ok()?;
                scaler
                    .Initialize(&frame, tw, th, WICBitmapInterpolationModeFant)
                    .ok()?;
                windows::core::Interface::cast(&scaler).ok()?
            } else {
                windows::core::Interface::cast(&frame).ok()?
            };

            let out_stream = CreateStreamOnHGlobal(HGLOBAL::default(), BOOL(1)).ok()?;
            let encoder = factory
                .CreateEncoder(&GUID_ContainerFormatPng, std::ptr::null())
                .ok()?;
            encoder
                .Initialize(&out_stream, WICBitmapEncoderNoCache)
                .ok()?;

            let mut out_frame = None;
            let mut props = None;
            encoder
                .CreateNewFrame(&mut out_frame, &mut props)
                .ok()?;
            let out_frame = out_frame?;
            out_frame.Initialize(props.as_ref()).ok()?;
            out_frame.SetSize(tw, th).ok()?;
            out_frame.WriteSource(&source, std::ptr::null()).ok()?;
            out_frame.Commit().ok()?;
            encoder.Commit().ok()?;

            let mut stat = STATSTG::default();
            out_stream.Stat(&mut stat, STATFLAG_NONAME).ok()?;
            let stream_len = usize::try_from(stat.cbSize).ok()?;
            out_stream.Seek(0, STREAM_SEEK_SET, None).ok()?;
            let out_hmem = GetHGlobalFromStream(&out_stream).ok()?;
            let alloc_len = GlobalSize(out_hmem);
            let out_len = stream_len.min(alloc_len);
            if out_len == 0 {
                return None;
            }
            let out_ptr = GlobalLock(out_hmem);
            if out_ptr.is_null() {
                return None;
            }
            let mut buf = Zeroizing::new(vec![0u8; out_len]);
            std::ptr::copy_nonoverlapping(out_ptr as *const u8, buf.as_mut_ptr(), out_len);
            let _ = GlobalUnlock(out_hmem);

            Some(format!("data:image/png;base64,{}", B64.encode(&*buf)))
        })();

        if should_uninit {
            CoUninitialize();
        }
        result
    }
}

#[cfg(not(windows))]
pub fn generate_image_thumbnail_data_url(_bytes: &[u8], _max_edge: u32) -> Option<String> {
    None
}

#[cfg(test)]
mod tests {
    use super::{encode_bgra_as_dib, sanitize_download_filename};

    #[test]
    fn sanitize_download_filename_strips_paths_and_reserved_chars() {
        assert_eq!(sanitize_download_filename("../../evil<pic>:?.png"), "evil_pic___.png");
        assert_eq!(sanitize_download_filename("C:\\temp\\my photo.jpg"), "my photo.jpg");
        assert_eq!(sanitize_download_filename("..."), "attachment");
        assert_eq!(sanitize_download_filename("  "), "attachment");
    }

    #[test]
    fn encode_bgra_as_dib_writes_header_and_flips_rows_bottom_up() {
        // 2x2 image: top row [1,2,3,4 | 5,6,7,8], bottom row [9,10,11,12 | 13,14,15,16]
        let top_down = vec![
            1, 2, 3, 4, 5, 6, 7, 8, // row 0 (top)
            9, 10, 11, 12, 13, 14, 15, 16, // row 1 (bottom)
        ];
        let dib = encode_bgra_as_dib(2, 2, &top_down).expect("valid dib");
        assert_eq!(dib.len(), 40 + 16);
        assert_eq!(u32::from_le_bytes(dib[0..4].try_into().unwrap()), 40);
        assert_eq!(i32::from_le_bytes(dib[4..8].try_into().unwrap()), 2);
        assert_eq!(i32::from_le_bytes(dib[8..12].try_into().unwrap()), 2);
        assert_eq!(u16::from_le_bytes(dib[14..16].try_into().unwrap()), 32);
        // Bottom row emitted first in DIB pixel array
        assert_eq!(&dib[40..48], &[9, 10, 11, 12, 13, 14, 15, 16]);
        assert_eq!(&dib[48..56], &[1, 2, 3, 4, 5, 6, 7, 8]);
    }
}
