'''
GDAL-free GeoTIFF I/O for TouchTerrain, built on tifffile + pyproj + shapely (+ numpy/scipy/PIL).

Replaces the small subset of GDAL/OSR that TouchTerrain uses:
    gdal.Open / GetRasterBand / ReadAsArray / GetNoDataValue / GetGeoTransform / GetProjection  -> GeoRaster
    gdal.Warp(cutlineDSName=..., cropToCutline=True, CUTLINE_ALL_TOUCHED=TRUE)                  -> clip_to_polygon()
    gdal.Warp(dstSRS=..., resampleAlg=bilinear)                                                  -> reproject()
    osr.CoordinateTransformation                                                                 -> GeoRaster.lonlat_to_xy(), pyproj

Limitations (by design):
    - GeoTIFF only (no other GDAL raster formats)
    - north-up rasters only (no rotation/skew)
    - the CRS must be identified by an EPSG code in the GeoTIFF keys (user-defined CRSs are rejected)
    - only band 1 is read
'''
import math
import re

import numpy as np
import pyproj
import shapely
import tifffile
from PIL import Image, ImageDraw
from scipy import ndimage

GDAL_NODATA_TAG = 42113
USER_DEFINED = 32767 # GeoTIFF "user defined" code, we can't build a CRS from that


class RasterError(Exception):
    pass


# ---------------------------------------------------------------- reading ----

def _tiff_nodata(page):
    tag = page.tags.get(GDAL_NODATA_TAG)
    if tag is None:
        return None
    try:
        return float(str(tag.value).strip().strip("\x00"))
    except ValueError:
        return None


def _user_defined_geodetic(gm):
    code = gm.get("GeographicTypeGeoKey")
    if code is not None and int(code) != USER_DEFINED:
        return pyproj.CRS.from_epsg(int(code))
    a = gm.get("GeogSemiMajorAxisGeoKey")
    if a is None:
        raise RasterError("user-defined GeoTIFF CRS has no datum/ellipsoid")
    if gm.get("GeogInvFlatteningGeoKey"):
        return pyproj.CRS.from_dict({"proj": "longlat", "a": a, "rf": gm["GeogInvFlatteningGeoKey"], "no_defs": True})
    return pyproj.CRS.from_dict({"proj": "longlat", "a": a, "b": gm.get("GeogSemiMinorAxisGeoKey", a), "no_defs": True})


def _user_defined_crs(gm):
    ''' Build a CRS from the projection parameters in the GeoKeys (the way ArcGIS/QGIS often write them,
        e.g. "USA_Contiguous_Lambert_Conformal_Conic" with ProjectedCSTypeGeoKey = 32767).
        Supports the common projections, metre units only. '''
    from pyproj.crs import ProjectedCRS
    from pyproj.crs import coordinate_operation as co

    if int(gm.get("ProjLinearUnitsGeoKey", 9001)) != 9001:
        raise RasterError("user-defined GeoTIFF CRS with non-metre linear units is not supported")
    ct = gm.get("ProjCoordTransGeoKey")
    if ct is None:
        raise RasterError("user-defined GeoTIFF CRS has no ProjCoordTransGeoKey")
    ct = int(ct)

    def g(*names, default=0.0):
        for n in names:
            if n in gm:
                return float(gm[n])
        return default

    lat0 = g("ProjNatOriginLatGeoKey", "ProjFalseOriginLatGeoKey", "ProjCenterLatGeoKey")
    lon0 = g("ProjNatOriginLongGeoKey", "ProjFalseOriginLongGeoKey", "ProjCenterLongGeoKey", "ProjStraightVertPoleLongGeoKey")
    fe = g("ProjFalseEastingGeoKey", "ProjFalseOriginEastingGeoKey", "ProjCenterEastingGeoKey")
    fn = g("ProjFalseNorthingGeoKey", "ProjFalseOriginNorthingGeoKey", "ProjCenterNorthingGeoKey")
    k0 = g("ProjScaleAtNatOriginGeoKey", "ProjScaleAtCenterGeoKey", default=1.0)
    sp1, sp2 = g("ProjStdParallel1GeoKey"), g("ProjStdParallel2GeoKey")

    if ct == 1:    # TransverseMercator
        conv = co.TransverseMercatorConversion(lat0, lon0, fe, fn, k0)
    elif ct == 7:  # Mercator
        conv = co.MercatorAConversion(lat0, lon0, k0, fe, fn)
    elif ct == 8:  # LambertConfConic_2SP
        conv = co.LambertConformalConic2SPConversion(sp1, sp2, lat0, lon0, fe, fn)
    elif ct == 9:  # LambertConfConic_Helmert (1SP)
        conv = co.LambertConformalConic1SPConversion(lat0, lon0, k0, fe, fn)
    elif ct == 10: # LambertAzimEqualArea
        conv = co.LambertAzimuthalEqualAreaConversion(lat0, lon0, fe, fn)
    elif ct == 11: # AlbersEqualArea
        conv = co.AlbersEqualAreaConversion(sp1, sp2, lat0, lon0, fe, fn)
    else:
        raise RasterError(f"user-defined GeoTIFF CRS with ProjCoordTrans code {ct} is not supported")

    name = str(gm.get("GTCitationGeoKey", "user defined")).strip("\x00 |")
    return ProjectedCRS(conv, geodetic_crs=_user_defined_geodetic(gm), name=name)


def _geotiff_crs(gm):
    for key in ("ProjectedCSTypeGeoKey", "GeographicTypeGeoKey"):
        code = gm.get(key)
        if code is None:
            continue
        code = int(code)
        if code == USER_DEFINED:
            if key == "ProjectedCSTypeGeoKey":
                return _user_defined_crs(gm)
            raise RasterError("user-defined geographic CRSs are not supported")
        return pyproj.CRS.from_epsg(code)
    raise RasterError("GeoTIFF has no CRS (no ProjectedCSTypeGeoKey or GeographicTypeGeoKey)")


def _geotiff_transform(gm):
    ''' returns a GDAL-style geotransform (x0, xres, 0, y0, 0, yres) '''
    if "ModelTransformation" in gm:
        m = np.asarray(gm["ModelTransformation"], dtype=float).reshape(4, 4)
        if m[0, 1] != 0 or m[1, 0] != 0:
            raise RasterError("rotated/skewed GeoTIFFs are not supported")
        gt = [m[0, 3], m[0, 0], 0.0, m[1, 3], 0.0, m[1, 1]]
    elif "ModelPixelScale" in gm and "ModelTiepoint" in gm:
        sx, sy = gm["ModelPixelScale"][:2]
        i, j, _, x, y = gm["ModelTiepoint"][:5]
        gt = [x - i * sx, sx, 0.0, y + j * sy, 0.0, -sy]
    else:
        raise RasterError("GeoTIFF has no georeferencing (no ModelPixelScale/ModelTiepoint)")

    if int(gm.get("GTRasterTypeGeoKey", 1)) == 2: # PixelIsPoint: GDAL shifts by half a pixel
        gt[0] -= gt[1] / 2.0
        gt[3] -= gt[5] / 2.0
    return tuple(float(v) for v in gt)


class GeoRaster:
    ''' A single-band, north-up georeferenced raster read from a GeoTIFF.
        Attributes:
            array:     2D numpy array (band 1, native dtype)
            transform: GDAL-style geotransform (x0, xres, 0, y0, 0, yres), yres is negative for north-up
            crs:       pyproj.CRS
            nodata:    float or None
    '''
    def __init__(self, array, transform, crs, nodata=None, path=None, geo_tags=None):
        self.array = array
        self.transform = tuple(transform)
        self.crs = crs
        self.nodata = nodata
        self.path = path
        self.geo_tags = geo_tags # raw GeoKey tags of the source file, reused when writing the same CRS

    @classmethod
    def open(cls, path):
        try:
            with tifffile.TiffFile(path) as tif:
                page = tif.pages[0]
                gm = tif.geotiff_metadata
                arr = page.asarray()
                if page.samplesperpixel > 1: # only use band 1
                    arr = arr[..., 0] if page.planarconfig == tifffile.PLANARCONFIG.CONTIG else arr[0]
                nodata = _tiff_nodata(page)
                if gm:
                    transform = _geotiff_transform(gm)
                    crs = _geotiff_crs(gm)
                    geo_tags = [(t.code, int(t.dtype), t.count, t.value, True)
                                for t in (page.tags.get(c) for c in (34735, 34736, 34737)) if t is not None]
                else: # plain TIFF: like GDAL, use the default geotransform (1 unit cells) and no CRS
                    transform, crs, geo_tags = (0.0, 1.0, 0.0, 0.0, 0.0, 1.0), None, None
        except RasterError:
            raise
        except Exception as e:
            raise RasterError(f"could not read {path} as GeoTIFF: {e}") from e
        if transform[2] != 0 or transform[4] != 0:
            raise RasterError("rotated/skewed GeoTIFFs are not supported")
        return cls(arr, transform, crs, nodata, path, geo_tags)

    # --- properties that mirror what the GDAL dataset provided
    @property
    def height(self):
        return self.array.shape[0]

    @property
    def width(self):
        return self.array.shape[1]

    @property
    def cell_size(self):
        ''' (width, height) of a cell, both positive '''
        return abs(self.transform[1]), abs(self.transform[5])

    def bounds(self):
        ''' (xmin, ymin, xmax, ymax) in the raster's own CRS '''
        x0, xr, _, y0, _, yr = self.transform
        x1 = x0 + self.width * xr
        y1 = y0 + self.height * yr
        return min(x0, x1), min(y0, y1), max(x0, x1), max(y0, y1)

    def bounds_wgs84(self):
        ''' (minlon, minlat, maxlon, maxlat), edges are densified so curved edges are covered '''
        t = pyproj.Transformer.from_crs(self.crs, "EPSG:4326", always_xy=True)
        return t.transform_bounds(*self.bounds(), densify_pts=21)

    @property
    def georeferenced(self):
        return self.crs is not None

    def projection_and_datum(self):
        ''' GDAL-style (PROJECTION, DATUM) attribute strings, e.g. ("Transverse_Mercator", "WGS_1984").
            PROJECTION is None for geographic CRSs and both are None without a CRS, same as GDAL. '''
        if self.crs is None:
            return None, None
        wkt = self.crs.to_wkt(version="WKT1_GDAL")
        proj = re.search(r'PROJECTION\["([^"]+)"', wkt)
        datum = re.search(r'DATUM\["([^"]+)"', wkt)
        return (proj.group(1) if proj else None), (datum.group(1) if datum else None)

    def linear_unit_m(self):
        ''' metres per CRS unit (1.0 for metres, ~0.3048 for feet) '''
        if self.crs.is_geographic:
            return None
        return self.crs.axis_info[0].unit_conversion_factor

    def is_web_mercator(self):
        return self.crs.to_epsg() in (3857, 900913) or self.crs.name in ("WGS 84 / Pseudo-Mercator",)

    def lonlat_to_xy(self, lon, lat):
        ''' transform WGS84 lon/lat (scalars or arrays) into this raster's CRS (x, y) '''
        t = pyproj.Transformer.from_crs("EPSG:4326", self.crs, always_xy=True)
        return t.transform(lon, lat)

    def xy_to_pixel(self, x, y):
        ''' CRS coordinates -> (col, row) as floats (cell edges are at integers) '''
        x0, xr, _, y0, _, yr = self.transform
        return (np.asarray(x) - x0) / xr, (np.asarray(y) - y0) / yr

    def valid_mask(self):
        ''' True where the cell has data (not nodata, not NaN) '''
        if np.issubdtype(self.array.dtype, np.floating):
            ok = ~np.isnan(self.array)
        else:
            ok = np.ones(self.array.shape, bool)
        if self.nodata is not None and not math.isnan(self.nodata):
            ok &= ~np.isclose(self.array, self.nodata)
        return ok


# ---------------------------------------------------------------- writing ----

def write_geotiff(path, array, transform, crs, nodata=None, geo_tags=None):
    ''' write a single-band, north-up, deflate compressed GeoTIFF.
        geo_tags: raw GeoKey tags (from GeoRaster.geo_tags) that describe crs; if None, crs needs an EPSG code. '''
    if transform[2] != 0 or transform[4] != 0:
        raise RasterError("rotated/skewed GeoTIFFs are not supported")
    x0, xr, _, y0, _, yr = transform

    if geo_tags is None:
        epsg = crs.to_epsg()
        if epsg is None:
            raise RasterError("can only write GeoTIFFs for CRSs with an EPSG code")
        if crs.is_geographic:
            keys = [(1024, 2), (1025, 1), (2048, epsg)]   # GTModelType=Geographic, RasterPixelIsArea, GeographicType
        else:
            keys = [(1024, 1), (1025, 1), (3072, epsg)]   # GTModelType=Projected, RasterPixelIsArea, ProjectedCSType
        key_dir = [1, 1, 0, len(keys)]
        for k, v in keys:
            key_dir += [k, 0, 1, v]
        geo_tags = [(34735, "H", len(key_dir), key_dir, True)]   # GeoKeyDirectory

    extratags = [
        (33550, "d", 3, (abs(xr), abs(yr), 0.0), True),   # ModelPixelScale
        (33922, "d", 6, (0.0, 0.0, 0.0, x0, y0, 0.0), True),  # ModelTiepoint
    ] + list(geo_tags)
    if nodata is not None:
        extratags.append((GDAL_NODATA_TAG, "s", 0, repr(float(nodata)), True))
    tifffile.imwrite(path, np.ascontiguousarray(array), photometric="minisblack",
                     compression="deflate", extratags=extratags)


# --------------------------------------------------------------- clipping ----

def _polygon_mask(poly_px, shape):
    ''' all-touched mask of a shapely polygon given in pixel coordinates (col,row), cells are unit boxes
        at integer positions. Cells whose box intersects the polygon are True (= GDAL CUTLINE_ALL_TOUCHED). '''
    h, w = shape
    # 1) fast approximate fill (cell centers inside), via PIL
    img = Image.new("L", (w, h), 0)
    draw = ImageDraw.Draw(img)
    rings = [poly_px.exterior] + list(poly_px.interiors)
    draw.polygon([(x - 0.5, y - 0.5) for x, y in rings[0].coords], fill=1)
    for hole in rings[1:]:
        draw.polygon([(x - 0.5, y - 0.5) for x, y in hole.coords], fill=0)
    fill = np.array(img, dtype=bool)

    # 2) cells away from the boundary are certain, only the boundary band is tested exactly
    sure_in = ndimage.binary_erosion(fill, iterations=2, border_value=1)
    band = ndimage.binary_dilation(fill, iterations=2) & ~sure_in
    rr, cc = np.nonzero(band)
    boxes = shapely.box(cc, rr, cc + 1, rr + 1)
    shapely.prepare(poly_px)
    hit = shapely.intersects(poly_px, boxes)
    mask = sure_in.copy()
    mask[rr[hit], cc[hit]] = True
    return mask


def clip_to_polygon(src, lonlat_coords, out_path, out_nodata=-32768.0):
    ''' Mask (all-touched) and crop a GeoRaster to a polygon given as WGS84 [[lon, lat], ...].
        The output keeps the source grid (cells are not resampled), cropped to the polygon's extent.
        Cells outside the polygon become out_nodata. Writes a GeoTIFF to out_path and returns the new GeoRaster. '''
    x, y = src.lonlat_to_xy([c[0] for c in lonlat_coords], [c[1] for c in lonlat_coords])
    col, row = src.xy_to_pixel(x, y)
    poly = shapely.Polygon(np.column_stack([col, row]))
    if not poly.is_valid:
        poly = shapely.make_valid(poly)
        if poly.geom_type != "Polygon":
            poly = max(shapely.get_parts(poly), key=lambda g: g.area)
    if poly.is_empty:
        raise RasterError("clip polygon is empty")

    cmin, rmin, cmax, rmax = poly.bounds
    eps = 1e-6 # a polygon edge on a cell boundary must not pull in the neighbouring cell because of float noise
    c0, r0 = max(int(math.floor(cmin + eps)), 0), max(int(math.floor(rmin + eps)), 0)
    c1, r1 = min(int(math.ceil(cmax - eps)), src.width), min(int(math.ceil(rmax - eps)), src.height)
    if c1 <= c0 or r1 <= r0:
        raise RasterError("clip polygon does not overlap the raster")

    poly_local = shapely.transform(poly, lambda a: a - [c0, r0])
    sub = src.array[r0:r1, c0:c1]
    mask = _polygon_mask(poly_local, sub.shape) & src.valid_mask()[r0:r1, c0:c1] # source nodata cells become out_nodata, like gdal.Warp
    out = np.where(mask, sub, np.asarray(out_nodata, dtype=sub.dtype))

    x0, xr, _, y0, _, yr = src.transform
    new_tf = (x0 + c0 * xr, xr, 0.0, y0 + r0 * yr, 0.0, yr)
    write_geotiff(out_path, out, new_tf, src.crs, out_nodata, src.geo_tags)
    return GeoRaster(out, new_tf, src.crs, out_nodata, out_path, src.geo_tags)


# ------------------------------------------------------------ reprojection ----

def _suggested_output(src, dst_crs, steps=21):
    ''' output grid like GDAL's GDALSuggestedWarpOutput: extent from densified edges, square cells sized so that
        the diagonal of the output has the same number of cells as the diagonal of the input '''
    t = pyproj.Transformer.from_crs(src.crs, dst_crs, always_xy=True)
    s = np.linspace(0, 1, steps)
    w, h = src.width, src.height
    cols = np.concatenate([s * w, s * w, np.zeros(steps), np.full(steps, w)])
    rows = np.concatenate([np.zeros(steps), np.full(steps, h), s * h, s * h])
    x0, xr, _, y0, _, yr = src.transform
    xs, ys = t.transform(x0 + cols * xr, y0 + rows * yr)
    ok = np.isfinite(xs) & np.isfinite(ys)
    if not ok.any():
        raise RasterError("raster extent cannot be transformed into the target CRS")
    xmin, xmax, ymin, ymax = xs[ok].min(), xs[ok].max(), ys[ok].min(), ys[ok].max()
    # cell size from the transformed (0,0)->(w,h) diagonal, not from the (inflated) bounding box diagonal
    cx, cy = t.transform([x0, x0 + w * xr], [y0, y0 + h * yr])
    px = math.hypot(cx[1] - cx[0], cy[1] - cy[0]) / math.hypot(w, h)
    nx, ny = int((xmax - xmin) / px + 0.5), int((ymax - ymin) / px + 0.5)
    return (float(xmin), px, 0.0, float(ymax), 0.0, -px), nx, ny


def reproject(src, dst_crs, out_path=None, chunk_rows=256):
    ''' Bilinear reprojection of a GeoRaster into dst_crs (anything pyproj.CRS.from_user_input takes).
        Returns the new GeoRaster; also writes it to out_path if given. Cells outside the source are nodata. '''
    dst_crs = pyproj.CRS.from_user_input(dst_crs)
    tf, nx, ny = _suggested_output(src, dst_crs)
    back = pyproj.Transformer.from_crs(dst_crs, src.crs, always_xy=True)

    nodata = src.nodata if src.nodata is not None else -32768.0
    valid = src.valid_mask()
    data = np.where(valid, src.array, 0).astype(np.float64)
    weight = valid.astype(np.float64) # bilinear over valid neighbours only (like gdal.Warp), so nodata edges don't grow
    out_dtype = src.array.dtype if np.issubdtype(src.array.dtype, np.floating) else np.float32
    out = np.empty((ny, nx), dtype=out_dtype)

    sx0, sxr, _, sy0, _, syr = src.transform

    # Like GDAL, don't run the (slow) exact transform for every cell: do it on a coarse grid of
    # dst cell centers and interpolate the source coordinates linearly in between.
    STEP = 8
    col_nodes = np.unique(np.append(np.arange(0, nx, STEP), nx - 1))
    row_nodes = np.unique(np.append(np.arange(0, ny, STEP), ny - 1))
    gx, gy = np.meshgrid(tf[0] + (col_nodes + 0.5) * tf[1], tf[3] + (row_nodes + 0.5) * tf[5])
    cx, cy = back.transform(gx, gy)
    coarse_col = np.where(np.isfinite(cx), (cx - sx0) / sxr - 0.5, np.nan) # source cell-center index space
    coarse_row = np.where(np.isfinite(cy), (cy - sy0) / syr - 0.5, np.nan)
    frac_col = np.interp(np.arange(nx), col_nodes, np.arange(len(col_nodes)))
    frac_row = np.interp(np.arange(ny), row_nodes, np.arange(len(row_nodes)))

    for r in range(0, ny, chunk_rows):
        r1 = min(r + chunk_rows, ny)
        fr, fc = np.meshgrid(frac_row[r:r1], frac_col, indexing="ij")
        scol = ndimage.map_coordinates(coarse_col, [fr, fc], order=1, mode="nearest")
        srow = ndimage.map_coordinates(coarse_row, [fr, fc], order=1, mode="nearest")
        inside = np.isfinite(scol) & np.isfinite(srow)
        inside &= (scol >= -0.5) & (scol <= src.width - 0.5) & (srow >= -0.5) & (srow <= src.height - 0.5)
        scol = np.where(inside, scol, 0)
        srow = np.where(inside, srow, 0)
        coords = [srow, scol]
        vals = ndimage.map_coordinates(data, coords, order=1, mode="nearest")
        wts = ndimage.map_coordinates(weight, coords, order=1, mode="nearest")
        nr = np.clip(np.rint(srow).astype(np.intp), 0, src.height - 1)
        nc = np.clip(np.rint(scol).astype(np.intp), 0, src.width - 1)
        good = inside & (wts > 1e-9) & valid[nr, nc] # nearest cell must have data (matches gdal.Warp)
        vals = np.where(good, vals / np.where(good, wts, 1.0), np.nan)
        out[r:r1] = np.where(np.isnan(vals), nodata, vals).astype(out_dtype)

    if out_path is not None:
        write_geotiff(out_path, out, tf, dst_crs, nodata)
    return GeoRaster(out, tf, dst_crs, nodata, out_path)
