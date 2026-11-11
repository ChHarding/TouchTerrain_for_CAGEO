// TouchTerrain ESRI/Leaflet version
// Migrated from Google Maps to Leaflet + ESRI basemaps

//
// GLOBALS - Template variables are defined in index.html script block
// These are the runtime variables used by the application
//
let map = null; // Leaflet map object
let rectangle = null;  // red box
let polygon = null;    // yellow polygon from kml
let div_lines_x = [];
let div_lines_y = [];
let marker = null;     // search result marker
let overlay = null;    // DEM overlay layer
let dem_boundary_layer = null;  // green coverage outline for IC DEMs
let basemap_layer = null; // current basemap layer
let current_basemap = 'Streets';

// Max native zoom per ESRI basemap — tiles above this zoom are scaled up by Leaflet
// rather than requesting non-existent tiles (which return grey "not available" placeholders).
const BASEMAP_MAX_NATIVE_ZOOM = {
    NationalGeographic: 16,
    Topographic:        23,
    Streets:            23,
    ImageryClarity:     19,
};
// DEMs that require a minimum zoom level before hillshade tiles are useful.
// At zoom < minZoom the overlay is removed and a hint is shown instead.
const HIRES_DEMS = {
    'USGS/3DEP/1m':                   14,
    'IGN/RGE_ALTI/1M/2_0/FXX':        14,
    'UK/EA/ENGLAND_1M_TERRAIN/2022':   14,
    'AU/GA/AUSTRALIA_5M_DEM':          14,
};
let _boundary_color = null;  // stroke color of the current DEM boundary layer
let corner_handles = []; // custom corner drag handles (NE/NW/SE/SW)
let edge_handles = [];   // custom edge-midpoint drag handles (N/S/E/W)
let _drag_anchor_ll = null; // anchor latlng (opposite corner) during corner drag
let _drag_anchor_px = null; // anchor pixel position during corner drag
let _drag_ratio_px  = null; // pixel width/height ratio for Shift+constrained drag
let _shift_held = false;    // true while Shift key is physically held down
window.addEventListener('keydown', function(e) { if (e.key === 'Shift') _shift_held = true;  });
window.addEventListener('keyup',   function(e) { if (e.key === 'Shift') _shift_held = false; });

function getById(id) {
    return document.getElementById(id);
}

// Update the boundary polygon fill based on the current zoom level.
// Below the DEM's min-zoom threshold the polygon is filled at 0.2 alpha so
// the coverage area is visible while zoomed out; at or above threshold it
// reverts to hollow (outline-only) to avoid obscuring the hillshade.
function _updateBoundaryFill() {
    if (!dem_boundary_layer || !_boundary_color) return;
    const minZoom = HIRES_DEMS[window.DEM_name] || 0;
    if (minZoom > 0 && map.getZoom() < minZoom) {
        dem_boundary_layer.setStyle({ fill: true, fillColor: _boundary_color, fillOpacity: 0.1 });
    } else {
        dem_boundary_layer.setStyle({ fill: false, fillOpacity: 0 });
    }
}

//
// MAP INITIALIZATION AND SETUP
//
window.onload = function () {
    
    // Initialize Leaflet map with ESRI basemap
    map = L.map('map', {
        center: [map_lat, map_lon],
        zoom: map_zoom,
        maxZoom: 18,            // GEE hillshade tiles are not available beyond zoom 18
        boxZoom: false,         // disable Shift+drag box-zoom so Shift+corner-drag works
        doubleClickZoom: false
    });

    // Build an ESRI tile URL for the given service name.
    // Use L.esri.basemapLayer so esri-leaflet handles raster vs vector tiles and
    // token passing automatically for both the public CDN and the authenticated
    // Location Platform CDN.
    var _esriBasemapOpts = window.ESRI_API_KEY ? { token: window.ESRI_API_KEY } : {};

    // Add ESRI Streets layer as default
    basemap_layer = L.esri.basemapLayer('Streets',
        Object.assign({ maxNativeZoom: BASEMAP_MAX_NATIVE_ZOOM['Streets'] || 19 }, _esriBasemapOpts)
    ).addTo(map);

    // Restore basemap from previous page load (survives DEM/sun/gamma refreshes)
    if (window.maptype && window.maptype !== 'roadmap' && window.maptype !== current_basemap) {
        switchBasemap(window.maptype);
    }

    // Add basemap selector dropdown control
    L.Control.BasemapSwitcher = L.Control.extend({
        onAdd: function(map) {
            let div = L.DomUtil.create('div', 'basemap-switcher');
            div.innerHTML =
                '<select id="basemap-select" class="basemap-select">'
              + '<option value="Streets" selected>Streets</option>'
              + '<option value="ImageryClarity">Satellite</option>'
              + '<option value="Topographic">Topographic</option>'
              + '<option value="NationalGeographic">National Geographic</option>'
              + '</select>';
            L.DomEvent.disableClickPropagation(div);
            L.DomEvent.disableScrollPropagation(div);
            return div;
        }
    });

    L.control.basemapSwitcher = function(opts) {
        return new L.Control.BasemapSwitcher(opts);
    }

    L.control.basemapSwitcher({ position: 'topleft' }).addTo(map);

    // Scale bar (metric + imperial)
    L.control.scale({ position: 'bottomleft', imperial: true, metric: true }).addTo(map);

    // Zoom level display — shown above the scale bars (bottomleft, added first so it stacks on top)
    const ZoomLevelControl = L.Control.extend({
        options: { position: 'bottomleft' },
        onAdd: function(m) {
            const div = L.DomUtil.create('div', '');
            Object.assign(div.style, {
                background: 'rgba(255,255,255,0.8)', border: '1px solid #999',
                borderRadius: '3px', padding: '1px 5px',
                font: '11px/1.5 Arial, sans-serif', color: '#333',
                boxShadow: '0 1px 3px rgba(0,0,0,0.3)'
            });
            div.id = 'zoom-level-display';
            div.textContent = 'zoom: ' + m.getZoom();
            m.on('zoomend', () => { div.textContent = 'zoom: ' + m.getZoom(); });
            return div;
        }
    });
    new ZoomLevelControl().addTo(map);

    // Mouse position (lat/lon display)
    L.control.mousePosition({ position: 'bottomright', numDigits: 4, prefix: 'Lat/Lon:&nbsp;' }).addTo(map);

    // Basemap select event handler
    setTimeout(function() {
        let sel = document.getElementById('basemap-select');
        if (sel) {
            sel.value = current_basemap;  // sync dropdown to basemap restored from reload
            sel.addEventListener('change', function() {
                switchBasemap(this.value);
            });
        }
    }, 500);

    // Initialize search with ESRI geocoder.
    // If an API key exists, always use it (including localhost) so local testing
    // matches production behavior for keyed geocoding.
    const _useGeocoderKey = Boolean(window.ESRI_API_KEY);

    const _geosearchOpts = {
        position: 'topleft',
        placeholder: 'Search for a place',
        title: 'Type in desired location and click on\nthe best auto suggestion to jump there',
        useMapBounds: false,
        collapseAfterResult: false,
        expanded: true,
        allowMultipleResults: false
    };
    if (_useGeocoderKey) {
        _geosearchOpts.providers = [L.esri.Geocoding.arcgisOnlineProvider({
            apikey: window.ESRI_API_KEY
        })];
    }

    const searchControl = L.esri.Geocoding.geosearch(_geosearchOpts).addTo(map);

    // Show geocoder failures (e.g., key/referrer auth issues) instead of silently spinning.
    const geocoderStatus = document.createElement('div');
    geocoderStatus.id = 'geocoder-status-msg';
    geocoderStatus.className = 'geocoder-status-msg';
    geocoderStatus.style.display = 'none';
    const mapEl = document.getElementById('map');
    if (mapEl) mapEl.appendChild(geocoderStatus);

    let geocoderWatchdog = null;
    function clearGeocoderStatus() {
        if (geocoderWatchdog) {
            clearTimeout(geocoderWatchdog);
            geocoderWatchdog = null;
        }
        geocoderStatus.style.display = 'none';
        geocoderStatus.textContent = '';
    }
    function startGeocoderWatchdog() {
        if (geocoderWatchdog) clearTimeout(geocoderWatchdog);
        geocoderWatchdog = setTimeout(function() {
            geocoderStatus.textContent = 'Search is taking too long. Geocoder may be blocked by API key/referrer settings.';
            geocoderStatus.style.display = 'block';
            browser_log('geocoder watchdog timeout: loading spinner did not resolve in 7s');
        }, 7000);
    }

    // Monitor the geocoder loading class so a stuck spinner raises a visible warning.
    setTimeout(function() {
        const geocoderControlEl = document.querySelector('.geocoder-control');
        if (!geocoderControlEl) return;

        const syncWatchdogWithLoadingState = function() {
            if (geocoderControlEl.classList.contains('geocoder-control-loading')) {
                startGeocoderWatchdog();
            } else {
                clearGeocoderStatus();
            }
        };

        const observer = new MutationObserver(syncWatchdogWithLoadingState);
        observer.observe(geocoderControlEl, { attributes: true, attributeFilter: ['class'] });

        const inputEl = geocoderControlEl.querySelector('.geocoder-control-input');
        if (inputEl) {
            inputEl.addEventListener('keydown', function(e) {
                if (e.key === 'Enter' && inputEl.value.trim().length > 0) {
                    startGeocoderWatchdog();
                }
            });
            inputEl.addEventListener('input', function() {
                if (!inputEl.value.trim()) clearGeocoderStatus();
            });
        }
    }, 0);

    // Create marker for search results; hide pin when its popup is closed
    marker = L.marker([0, 0], { opacity: 0 }).addTo(map);
    marker.on('popupclose', function() {
        marker.setOpacity(0);
    });

    // Handle search results
    searchControl.on('results', function(data) {
        clearGeocoderStatus();
        if (data.results && data.results.length > 0) {
            const result = data.results[0];
            const latlng = result.latlng;
            
            // Move map to location — use result bounds when available so cities/regions
            // zoom to their actual extent rather than always landing at level 13.
            if (result.bounds && result.bounds.isValid())
                map.fitBounds(result.bounds);
            else
                map.setView(latlng, 13);
            
            // Show marker
            marker.setLatLng(latlng);
            marker.setOpacity(1);
            marker.bindPopup(result.text).openPopup();
            
            // Track with Google Analytics if available
            if (typeof gtag === "function") {
                gtag('event', 'Placename', {
                    'event_category': 'SearchBoxText',
                    'event_label': result.text,
                    'value': '1',
                    'nonInteraction': true
                });
            }
            
            // Update hidden field
            document.getElementById('place').value = result.text;
            
            // Center print area box on result
            center_rectangle();
        }
    });

    // Initialize Earth Engine if MAPID is available
    if (MAPID && MAPID !== "None") {
        overlay = create_overlay(MAPID, map);
    }

    // Draw a per-DEM coloured coverage boundary if a boundary file is available
    // for the selected DEM.  window.valid_dem_ids is populated from the server's
    // app.config['VALID_DEM_IDS'] (set at startup from DEM_outlines/ contents).
    const _BOUNDARY_COLORS = {
        'AU/GA/AUSTRALIA_5M_DEM':        '#ff8c00',  // orange
        'IGN/RGE_ALTI/1M/2_0/FXX':      '#1e90ff',  // dodger blue
        'UK/EA/ENGLAND_1M_TERRAIN/2022': '#9932cc',  // purple
        'USGS/3DEP/1m':                  '#00ced1',  // dark cyan
    };
    if (dem_boundary_layer) { map.removeLayer(dem_boundary_layer); dem_boundary_layer = null; }
    _boundary_color = null;
    if (window.valid_dem_ids && window.valid_dem_ids.includes(window.DEM_name)) {
        const _bcolor = _BOUNDARY_COLORS[window.DEM_name] || '#00cc44';
        _boundary_color = _bcolor;
        fetch('/dem_boundary/' + window.DEM_name)
            .then(r => r.ok ? r.json() : null)
            .then(gj => {
                if (!gj || gj.error) return;
                dem_boundary_layer = L.geoJSON(gj, {
                    style: { color: _bcolor, weight: 2.5, fill: false, opacity: 0.9 }
                }).addTo(map);
                _updateBoundaryFill();  // apply correct fill for current zoom immediately
            })
            .catch(() => {});
    }

    // Create the red bounding box rectangle
    let bounds = L.latLngBounds(
        L.latLng(bllat, bllon),
        L.latLng(trlat, trlon)
    );
    
    rectangle = L.rectangle(bounds, {
        color: '#FF0000',
        weight: 2,
        fill: true,
        fillOpacity: 0.001   // near-zero but non-false so SVG interior is hit-testable
    }).addTo(map);
    // No enableEdit() — all handles are custom markers via create_corner_handles / create_edge_handles

    // Allow dragging inside the rectangle to move (translate) the whole box
    (function() {
        let el = rectangle.getElement();
        if (!el) return;
        el.style.cursor = 'move';

        el.addEventListener('mousedown', function(e) {
            if (e.button !== 0) return;
            e.preventDefault();
            e.stopPropagation();

            let rect    = map.getContainer().getBoundingClientRect();
            let startPx = L.point(e.clientX - rect.left, e.clientY - rect.top);
            let startLL = map.containerPointToLatLng(startPx);
            let startBounds = rectangle.getBounds();
            let startNE = startBounds.getNorthEast();
            let startSW = startBounds.getSouthWest();

            map.dragging.disable();
            map.getContainer().classList.add('editing-active');

            function onMouseMove(ev) {
                let rect2   = map.getContainer().getBoundingClientRect();
                let curPx   = L.point(ev.clientX - rect2.left, ev.clientY - rect2.top);
                let curLL   = map.containerPointToLatLng(curPx);
                let dlat    = curLL.lat - startLL.lat;
                let dlng    = curLL.lng - startLL.lng;
                rectangle.setBounds(L.latLngBounds(
                    L.latLng(startSW.lat + dlat, startSW.lng + dlng),
                    L.latLng(startNE.lat + dlat, startNE.lng + dlng)
                ));
                update_fields_live();
            }
            function onMouseUp() {
                document.removeEventListener('mousemove', onMouseMove);
                document.removeEventListener('mouseup',   onMouseUp);
                map.dragging.enable();
                map.getContainer().classList.remove('editing-active');
                create_corner_handles();
                create_edge_handles();
                update_corners_form();
            }
            document.addEventListener('mousemove', onMouseMove);
            document.addEventListener('mouseup',   onMouseUp);
        });
    })();

    // Create polygon for KML display (initially empty)
    polygon = L.polygon([], {
        color: '#FFFF00',
        weight: 2,
        fillOpacity: 0.1
    });

    // Center the selection box on first load — also creates corner + edge handles
    center_rectangle();

    // Map events
    map.on('moveend', saveMapSettings);
    map.on('zoomend', () => { saveMapSettings(); _updateBoundaryFill(); });

    // Initialize form values
    update_corners_form();
    init_terrain_settings();
    init_print_options();
    create_divison_lines();

    // Button event handlers
    const recenterBtn = getById("recenter-box-button");
    if (recenterBtn) {
        recenterBtn.onclick = center_rectangle;
    }
    
    // Handle update box button
    const updateBoxBtn = getById("options_update_box_button");
    if (updateBoxBtn) {
        updateBoxBtn.onclick = update_box;
    }
    
    // Tile configuration changes
    const numTilesX = getById("options_numTiles_x");
    if (numTilesX) {
        numTilesX.onchange = function() {
        calcTileHeight();
        create_divison_lines();
        setApproxDEMResolution_meters();
        };
    }
    
    const numTilesY = getById("options_numTiles_y");
    if (numTilesY) {
        numTilesY.onchange = function() {
        calcTileHeight();
        create_divison_lines();
        };
    }
    
    // Print resolution changes
    const printResolution = getById("options_print_resolution");
    if (printResolution) {
        printResolution.onchange = function() {
        setApproxDEMResolution_meters();
        };
    }
    
    const tileWidth = getById("options_tile_width");
    if (tileWidth) {
        tileWidth.onchange = function() {
        calcTileHeight();
        setApproxDEMResolution_meters();
        };
    }

    // Handle scale slider
    const scaleSlider = getById("scale");
    if (scaleSlider) {
        scaleSlider.onchange = function() {
        scale_box(this.value);
        };
    }

    // Handle KML file upload
    const fileInput = getById("kml_file");
    if (fileInput) {
        fileInput.addEventListener('change', function(e) {
      if (fileInput.files.length > 0) {
        let file = fileInput.files[0];
        
        // process kml file
        if(file.name.endsWith(".kml")){
            const reader = new FileReader();
            reader.onload = function(e) {
                const [bbox, latloncoords] = processKMLFile(e.target.result);
                if(!!bbox){ // not null => valid bounding box
                    rectangle.setBounds(bbox);
                    create_corner_handles();
                    create_edge_handles();
                    update_corners_form();
                    map.fitBounds(bbox);
                    polygon.setLatLngs(latloncoords);
                    polygon.addTo(map);
                    fileInput.name = "kml_file";
                    $('#kml_file_name').html(file.name);
                }else{
                    $('#kml_file_name').html("Error: " + file.name + " not a valid kml file!");
                    fileInput.name.value = null;
                    polygon.remove();
                }
            }
            reader.readAsText(file);
        }
      
        // unzip kmz file into kml first
        else if(file.name.endsWith(".kmz")){
            const reader = new zip.ZipReader(new zip.BlobReader(file));
            const entries = reader.getEntries();
            reader.getEntries().then(function(entries){
                if (entries.length) {
                    const text = entries[0].getData(
                        new zip.TextWriter()
                    ).then(function(text) {
                        const [bbox, latloncoords] = processKMLFile(text);
                        if(!!bbox){
                            rectangle.setBounds(bbox);
                            create_corner_handles();
                            create_edge_handles();
                            update_corners_form();
                            map.fitBounds(bbox);
                            polygon.setLatLngs(latloncoords);
                            polygon.addTo(map);
                            fileInput.name = "kml_file";
                            $('#kml_file_name').html(file.name);
                        }else{
                            $('#kml_file_name').html("Error: " + file.name + " not a valid kmz file!")
                            fileInput.name.value = null
                            polygon.remove();
                        }
                    });
                }
            })
        }
        else{
            $('#kml_file_name').html("Error: " + file.name + " not a valid kml/kmz file!")
            fileInput.name.value = null
            polygon.remove();
        }
      }
        });
    }

    // -----------------------------------------------------------------------
    // GeoTIFF upload handler
    // Uploads the file to /upload_geotiff, snaps the red box to the returned
    // bbox, removes all handles (box is now read-only), and stores the token
    // for the export form.  Clearing the input restores handles.
    // -----------------------------------------------------------------------

    // Log token value at the exact moment the export form is submitted
    const _exportForm = getById('accordion');
    if (_exportForm) {
        _exportForm.addEventListener('submit', function () {
            const _tf = getById('geotiff_token');
            console.log('[geotiff] FORM SUBMIT  geotiff_token field value="' + (_tf ? _tf.value : 'FIELD NOT FOUND') + '"');
        });
    }

    const geotiffInput = getById("geotiff_file");
    if (geotiffInput) {
        // Wire up the static clear-link so it works even before a file is chosen
        const _clearBtn = getById('geotiff_clear_btn');
        if (_clearBtn) {
            _clearBtn.addEventListener('click', function (e) {
                e.preventDefault();
                geotiffInput.value = '';  // reset file input
                geotiffInput.dispatchEvent(new Event('change'));
                // No reload — map stays at the exact same position/zoom, box gets handles back
            });
        }

        geotiffInput.addEventListener('change', function () {
            const statusDiv = getById("geotiff_status");
            const tokenField    = getById("geotiff_token");
            const filenameField = getById("geotiff_filename");

            // Helper: reset everything back to normal (handles restored)
            function _clearGeotiff(token) {
                console.log('[geotiff] _clearGeotiff called  token="' + token + '"  caller=' + (new Error().stack.split('\n')[2] || '?').trim());
                if (token) {
                    fetch('/clear_geotiff', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ token: token })
                    }).catch(() => {});
                }
                tokenField.value    = '';
                filenameField.value = '';
                statusDiv.style.display = 'none';
                statusDiv.textContent   = '';
                // Restore handles so the box is editable again
                create_corner_handles();
                create_edge_handles();
                // Re-enable box dragging
                const _rElC = rectangle.getElement();
                if (_rElC) { _rElC.style.pointerEvents = ''; _rElC.style.cursor = 'move'; }
                // Hillshade was never removed, nothing to restore
                // Hide the clear button
                if (_clearBtn) { _clearBtn.style.display = 'none'; }
                // Re-enable coordinate fields and recenter button
                ['trlat2','trlon2','bllat2','bllon2'].forEach(id => {
                    const el = getById(id); if (el) { el.readOnly = false; el.style.color = ''; el.style.backgroundColor = ''; }
                });
                const rcBtn = getById('recenter-box-button'); if (rcBtn) rcBtn.disabled = false;
                // Restore the DEM-based source resolution (was overwritten while GeoTIFF was active)
                SetDEM_name();
            }

            // If the user cleared the input, undo everything
            if (!geotiffInput.files || geotiffInput.files.length === 0) {
                console.log('[geotiff] file input cleared by user');
                _clearGeotiff(tokenField.value);
                $('#geotiff_file_name').html('Optional local GeoTIFF DEM:');
                return;
            }

            const file = geotiffInput.files[0];

            // Client-side extension check
            if (!/\.(tif|tiff)$/i.test(file.name)) {
                statusDiv.textContent   = 'Error: file must be a .tif or .tiff';
                statusDiv.style.color   = 'red';
                statusDiv.style.display = 'block';
                $('#geotiff_file_name').html('Error: not a .tif/.tiff file');
                _clearGeotiff(tokenField.value);
                return;
            }

            // Clear any previous token before uploading a new file
            // NOTE: we do NOT delete it here — we wait until the new upload succeeds
            // so that a failed upload doesn't lose the previously working token.
            const _prevToken = tokenField.value;
            tokenField.value    = '';
            filenameField.value = '';
            statusDiv.style.display = 'none';
            statusDiv.textContent   = '';
            if (_clearBtn) { _clearBtn.style.display = 'none'; }
            // Re-enable coord fields / recenter while uploading
            ['trlat2','trlon2','bllat2','bllon2'].forEach(id => {
                const el = getById(id); if (el) { el.readOnly = false; el.style.color = ''; el.style.backgroundColor = ''; }
            });
            const _rcBtnPre = getById('recenter-box-button'); if (_rcBtnPre) _rcBtnPre.disabled = false;
            console.log('[geotiff] staging new upload; old token "' + _prevToken + '" held until new upload succeeds');

            statusDiv.textContent   = 'Uploading and validating…';
            statusDiv.style.color   = '#555';
            statusDiv.style.display = 'block';
            $('#geotiff_file_name').html(file.name + ' — uploading…');

            const fd = new FormData();
            fd.append('geotiff_file', file);

            fetch('/upload_geotiff', { method: 'POST', body: fd })
                .then(r => r.json().then(data => ({ ok: r.ok, data })))
                .then(({ ok, data }) => {
                    if (!ok || data.error) {
                        const msg = data.error || 'upload failed';
                        statusDiv.textContent   = 'Error: ' + msg;
                        statusDiv.style.color   = 'red';
                        statusDiv.style.display = 'block';
                        $('#geotiff_file_name').html('Error: ' + msg);
                        return;
                    }

                    // New upload succeeded — now safe to delete the old server file
                    if (_prevToken) {
                        console.log('[geotiff] new upload OK — now deleting old token "' + _prevToken + '"');
                        fetch('/clear_geotiff', {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ token: _prevToken })
                        }).catch(() => {});
                    }

                    // Store token + filename for the export form
                    tokenField.value    = data.token;
                    filenameField.value = data.filename;
                    console.log('[geotiff] upload SUCCESS  server token="' + data.token + '"  tokenField.value after set="' + tokenField.value + '"');

                    // Snap red box to GeoTIFF extent
                    const newBounds = L.latLngBounds(
                        L.latLng(data.minlat, data.minlon),
                        L.latLng(data.maxlat, data.maxlon)
                    );
                    rectangle.setBounds(newBounds);
                    update_corners_form();
                    map.fitBounds(newBounds, { padding: [20, 20] });

                    // Remove handles — box is fixed to the GeoTIFF extent
                    remove_corner_handles();
                    remove_edge_handles();
                    // Disable box dragging (pointer-events:none makes mouse pass through the SVG element)
                    const _rEl = rectangle.getElement();
                    if (_rEl) { _rEl.style.pointerEvents = 'none'; _rEl.style.cursor = 'default'; }
                    // GEE hillshade stays visible — user can still see/change the DEM source in GeoTIFF mode
                    // Show the clear button
                    if (_clearBtn) { _clearBtn.style.display = 'inline-block'; }

                    // Make coordinate fields read-only in geotiff mode (readonly still submits values, disabled does not)
                    ['trlat2','trlon2','bllat2','bllon2'].forEach(id => {
                        const el = getById(id); if (el) { el.readOnly = true; el.style.color = '#888'; el.style.backgroundColor = '#e9ecef'; }
                    });
                    const rcBtn = getById('recenter-box-button'); if (rcBtn) rcBtn.disabled = true;

                    // Status message: filename + reprojection note (extent is visible in the coordinate fields)
                    const reproj = data.reprojected_msg ? `  (${data.reprojected_msg})` : '';
                    statusDiv.textContent   = '✓ ' + data.filename + reproj;
                    statusDiv.style.color   = data.reprojected_msg ? '#b8860b' : 'green';  // amber if reprojected
                    statusDiv.style.display = 'block';
                    $('#geotiff_file_name').html(data.filename);

                    // Overwrite "source DEM is: X m" with the GeoTIFF's actual pixel resolution
                    if (data.geotiff_res_m != null) {
                        const _srcRes = document.getElementById('source_resolution');
                        if (_srcRes) {
                            _srcRes.value     = data.geotiff_res_m;
                            _srcRes.innerHTML = data.geotiff_res_m + ' m';
                        }
                    }
                })
                .catch(err => {
                    console.log('[geotiff] upload fetch ERROR: ' + err.message);
                    statusDiv.textContent   = 'Error: ' + err.message;
                    statusDiv.style.color   = 'red';
                    statusDiv.style.display = 'block';
                    $('#geotiff_file_name').html('Upload error');
                    _clearGeotiff('');
                });
        });
    }

    // Help popovers (keeping all existing popover code)
    $('#Whats_new__popover').popover({
        content: 'Mouse over the question marks to see the help text or click on it to toggle the text on/off<br><br>\
                  New in 3.6: Added Colab notebook support, the easiest way to <a href="http://colab.research.google.com/github/ChHarding/TouchTerrain_for_CAGEO/blob/master/TouchTerrain_jupyter_starters_colab.ipynb"  target="_blank"> run TouchTerrain standalone!</a><br>\
                  New in 3.5: large processing jobs should no longer time out. Simplified bottom.<br>\
                  <ul><li>Help popups explain the different options and settings.</li>\
                      <li>Better z-scaling: will let you define how tall you want your printed model to be (model height), \
                        automatically calculates the required z-scale value.</li>\
                      <li>Help hints for CNC users.</li>\
                      <li>.kmz files (compressed kml) can now be used for polygons, in addition to .kml files.</li>\
                      </ul>',
        html: true,
        trigger: 'click hover',
        placement: 'auto'
    });

    $('#terrain_settings_popover').popover({
        content: 'Click on the Terrain settings label to expand or compact this section. <br> \
                  Terrain settings define the type and appearance of the gray hillshade overlay.\
                  You can change the type of the basemap (Street Map, Satellite, etc.) via the pulldown in teh upper left.<br>',
        html: true,
        trigger: 'click hover',
        delay: { "show": 500, "hide": 0 },
        placement: 'auto'
    });

    $('#elevation_data_source_popover').popover({
        content: ' Elevation data source defines which DEM (Digital Elevation Model) will be used and at what resolution.\
                   The highest resolution DEM, the 10m USGS/3DEP/10m_collection DEM, is only available for the lower 48 US states. Outside the US,\
                   use AW3D30 (30m resolution). For more info on the current DEM source, click on the (DEM info) link.\
                   The current DEM will appear as a gray hillshade (relief) layer overlaying the basemap.',
        html: true,
        trigger: 'click hover',
        delay: { "show": 500, "hide": 0 },
        placement: 'left'
    });
    
    $('#transparency_popover').popover({
        content: 'This slider sets the transparency of the gray hillshade overlay. Full transparency (full right) completely hides the hillshade,\
                  completely to the left, completely hides the basemap.',
        html: true,
        trigger: 'click hover',
        delay: { "show": 500, "hide": 0 },
        placement: 'auto'
    });
 
    $('#gamma_popover').popover({
        content: 'Gamma (default 1.0) can be used to change contrast and brightness of the hillshade overlay \
                  Gamma > 1.0 will brighten, Gamma < 1.0 will darken the overlay. To set the gamma value directly, \
                  type in your new value and hit Enter. Note, however, that setting a sun angle will automatically set a gamma value in order\
                  to account for illumination differences.',  
        html: true,
        trigger: 'click hover',
        delay: { "show": 500, "hide": 0 },
        placement: 'auto'
    });
    
    $('#sun_direction_popover').popover({
        content: 'Hillshading is based on rays from a virtual sun illuminating the terrain. Sun direction defines at which compass heading (0 - 360) the sun sits\
                  on the horizon (default: North-West). Changing the direction can be useful to better illuminate directional slope patterns\
                  e.g. sun shining from the North will accentuate East-West stretching hills. Note that some directions, especially sun from the South,\
                  can lead to hills and valleys appearing inverted!',  
        html: true,
        trigger: 'click hover',
        delay: { "show": 500, "hide": 0 },
        placement: 'auto'
    });

    $('#sun_angle_popover').popover({
        content: 'Hillshading is based on rays from a virtual sun illuminating the terrain. Sun angle defines the vertical angle of the sun above the horizon \
                  (default: 45 degr.). Lower sun angles can be useful to better illuminate low relief areas, such as river deltas. \
                  Note that changing sun angle adjusts the gamma value to counteract the darkening effect of lower angles.',  
        html: true,
        trigger: 'click hover',
        delay: { "show": 500, "hide": 0 },
        placement: 'auto'
    });

    $('#area_selection_box_popover').popover({
        content: 'Click on the Area Selection Box label to expand or compact this section. <br> \
                  This section deals with selecting the area to be printed, shown by the red box inside the map.\
                  <br>If you don\'t see a red box, click on the blue button to the right (Re-center box on map).<br> Drag the box around and\
                  adjust the sides and corners to your liking.<a href="https://iastate.box.com/s/r7jzwoqfv75f1kok4t81cxrjx64p52bg" target="_blank">(video)</a><br>\
                  You can also type in the lat./long. coordinates of the top-right and\
                  bottom-left corners of the box.<a href="https://iastate.box.com/s/pg6xwp92jynvhb439vevi4he0cminom6" target="_blank">(video)</a><br>\
                  Or, you can upload Google Earth kml/kmz files with a single polygon to define the boundary of your print area. \
                  The polygon will be shown in yellow with the red box wrapped around it.<a href="https://iastate.box.com/s/qbs56sh0grboq7nxyg19ixj20m4p4i6o" target="_blank">(video)</a>',  
        html: true,
        trigger: 'click hover',
        delay: { "show": 500, "hide": 0 },
        placement: 'right'
    });

    $('#3D_printer_options_popover').popover({
        content: 'Click on the 3D printer options label to expand or compact this section. <br> \
                  This section defines specific parameters for your model, such as its  physical dimensions.\
                  This works best if you know a bit about the 3D printer, such as the width and height of the printer\'s\
                  buildplate to help you decide the maximum size of the terrain model it can print.<br>\
                  A a minimum you only need to set the size, however, you should also look at the z-scale.<br>\
                  Once values are set, hit the green Export button below to download your model.',  
        html: true,
        trigger: 'click hover',
        delay: { "show": 500, "hide": 0 },
        placement: 'right'
    });

    $('#3D_printer_CNC_options_popover').popover({
        content: 'Some tips for CNC users: <br> \
                  For model size (Width, Height) and Nozzle diameter (below), select from the CNC presets.\
                  These should give you a reasonable overall level of detail for your model, but verify this with the Preview.<br>\
                  If the Effective DEM Resolution field turn yellow, lower either your size or detail.<br>\
                  Leave all other 3D printer options at their defaults.',  
        html: true,
        trigger: 'click hover',
        delay: { "show": 500, "hide": 0 },
        placement: 'right'
    });

    $('#tile_width_popover').popover({
        content: 'This defines the desired size for your 3D terrain model in mm. <a href="https://iastate.box.com/s/0gid32di66grinm85pj2733fnmx16f5l" target="_blank">(video)</a>\
                  You only need to set the width (corresponding to the East/West\
                  extent of your box), the height (North-South extent) will be calculated automatically. Ensure that your model fits within the dimensions of\
                  your 3D printer\'s buildplate. If you are subdividing your model into multiple tiles, each tile will be of the size set here.<br>',  
        html: true,
        trigger: 'click hover',
        delay: { "show": 500, "hide": 0 },
        placement: 'right'
    });

    $('#print_resolution_popover').popover({
        content: 'This value defines how much detail your terrain model can contain. 3D printed terrain models are essentially limited by the size of the\
                  nozzle used by your 3D printer (typically 0.4 mm diameter). Adjust this value if you are using a different nozzle size. \
                  Setting it to an artificially smaller value may improve some prints marginally. If you run into server limitations, \
                  increase the nozzle size.',  
        html: true,
        trigger: 'click hover',
        delay: { "show": 500, "hide": 0 },
        placement: 'top'
    });

    $('#tile_config_popover').popover({
        content: 'If you want to print out a terrain model at a larger size than your buildplate permits, you can subdivide it into smaller parts (tiles)\
                  <a href="https://iastate.box.com/s/ccem0equbdmzvz1v9oimujqa7c7cfv1e" target="_blank">(video)</a>. Set the number of subdivions\
                  in the x and y direction here, which will be shown inside your box.<br>\
                  Each tile will be of the size defined under Width/Height (see above).',  
        html: true,
        trigger: 'click hover',
        delay: { "show": 500, "hide": 0 },
        placement: 'top'
    });
    
    $('#effective_resolution_popover').popover({
        content: 'This value indicates to which (effective) resolution the DEM will be down-sampled to from it\'s original resolution. Depending\
                  on the width and nozzle size, this value will typically be considerably larger than the original resolution.<br>\
                  However, if this field turns yellow, you should increase the nozzle size a bit, otherwise you\'re oversampling the DEM, \
                  which is pointless.',  
        html: true,
        trigger: 'click hover',
        delay: { "show": 500, "hide": 0 },
        placement: 'top'
    });

    $('#base_thickness_popover').popover({
        content: 'This value defines how thick a base will be placed beneath the actual terrain model.\
                  <a href="https://iastate.box.com/s/rcg8b1ttsjy09tdoe3hxxk1tc9q8oi22" target="_blank">(video)</a>',  
        html: true,
        trigger: 'click hover',
        delay: { "show": 500, "hide": 0 },
        placement: 'top'
    });
    
    $('#zscale_popover').popover({
        content: 'This value defines if the terrain should be artificially exaggerated (scaled). The default (x 1.0) performs no exaggeration and is\
                  fine for mountainous terrain. Larger z-scale values are recommended if the terrain does not have a lot of relief. \
                  <a href="https://iastate.box.com/s/vakstntrd80oxmgfa83mq0tjg52kgbsg" target="_blank">(video)</a>.<br>\
                  Instead of setting an explicit z-scale value, you can also request your model to be scaled automatically to a certain\
                  height ("tallness"), which is the z-distance (in mm or inches) from the lowest to the highest elevation on you model.',  
        html: true,
        trigger: 'click hover',
        delay: { "show": 500, "hide": 0 },
        placement: 'top'
    });
    
    $('#fileformat_popover').popover({
        content: 'This selects the mesh file format (type) in which you model will be saved as. STLb (binary STL) is recommended.\
                  Use OBJ if you plan to use the terrain with 3D modeling software.',  
        html: true,
        trigger: 'click hover',
        delay: { "show": 500, "hide": 0 },
        placement: 'top'
    });

    $('#manual_settings_popover').popover({
        content: 'This field can be used to enter expert options or to override GUI settings via JSON format.\
                  <a href="https://github.com/ChHarding/TouchTerrain_for_CAGEO#processing-parameters" target="_blank">(reference))</a>\
                  <br>Examples: <ul>\
                  <li>"zscale":4.5 - overwrites the z-scale with a non-GUI value of 4.5</li>\
                  <li>"smooth_borders":false - prevents the smoothing of polygon borders (default: true)</li>\
                  <li>"lower_leq":[0,2] - lowers elevations <= 0 by 2m, useful to emphasize shorelines\
                  </ul>\
                  Separate multiple settings with a comma:<br>"zscale":4.5, "smooth_borders":false, "lower_leq":[0,2]',
        html: true,
        trigger: 'click hover',
        delay: { "show": 500, "hide": 0 },
        placement: 'top'
    });

    $('#recenter-box-button').popover({
        content: 'Will place the red print area box at the center of the map',
        html: true,
        trigger: 'hover',
        placement: 'auto',
        delay: { "show": 2000, "hide": 0 },
    });
    
}; // end of window.onload()


//
// HELPER FUNCTIONS
//

// Switch to a named ESRI basemap
function switchBasemap(esriName) {
    if (esriName === current_basemap) return;
    map.removeLayer(basemap_layer);
    var _esriBasemapOpts = window.ESRI_API_KEY ? { token: window.ESRI_API_KEY } : {};
    basemap_layer = L.esri.basemapLayer(esriName,
        Object.assign({ maxNativeZoom: BASEMAP_MAX_NATIVE_ZOOM[esriName] || 19 }, _esriBasemapOpts)
    ).addTo(map);
    current_basemap = esriName;
    if (overlay) overlay.bringToFront();
}

// Helper: update all 8 form fields from current rectangle bounds (no division lines)
function update_fields_live() {
    let nb = rectangle.getBounds();
    document.getElementById('trlat2').value = nb.getNorthEast().lat;
    document.getElementById('trlon2').value = nb.getNorthEast().lng;
    document.getElementById('bllat2').value = nb.getSouthWest().lat;
    document.getElementById('bllon2').value = nb.getSouthWest().lng;
    document.getElementById('trlat').value  = nb.getNorthEast().lat;
    document.getElementById('trlon').value  = nb.getNorthEast().lng;
    document.getElementById('bllat').value  = nb.getSouthWest().lat;
    document.getElementById('bllon').value  = nb.getSouthWest().lng;
}

// Helper: attach raw mousedown→mousemove/mouseup drag to a marker element.
// onMove(mapPoint) is called each mousemove; onDone() is called on mouseup.
function attach_raw_drag(markerEl, onMove, onDone) {
    markerEl.style.cursor = 'crosshair';
    markerEl.addEventListener('mousedown', function(e) {
        if (e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();
        map.dragging.disable();
        map.getContainer().classList.add('editing-active');

        function onMouseMove(ev) {
            let rect = map.getContainer().getBoundingClientRect();
            let px = L.point(ev.clientX - rect.left, ev.clientY - rect.top);
            onMove(px);
        }
        function onMouseUp() {
            document.removeEventListener('mousemove', onMouseMove);
            document.removeEventListener('mouseup',   onMouseUp);
            map.dragging.enable();
            map.getContainer().classList.remove('editing-active');
            onDone();
        }
        document.addEventListener('mousemove', onMouseMove);
        document.addEventListener('mouseup',   onMouseUp);
    });
}

// Remove and recreate corner handles (NE/NW/SE/SW)
function remove_corner_handles() {
    corner_handles.forEach(function(h) { h.remove(); });
    corner_handles = [];
}

function create_corner_handles() {
    remove_corner_handles();
    let b = rectangle.getBounds();
    let ne = b.getNorthEast();
    let sw = b.getSouthWest();

    const cornerIcon = L.divIcon({
        className: 'leaflet-vertex-icon',
        iconSize:   [12, 12],
        iconAnchor: [6,  6]
    });

    const cornerDefs = [
        { id: 'NE', latlng: L.latLng(ne.lat, ne.lng) },
        { id: 'NW', latlng: L.latLng(ne.lat, sw.lng) },
        { id: 'SE', latlng: L.latLng(sw.lat, ne.lng) },
        { id: 'SW', latlng: L.latLng(sw.lat, sw.lng) }
    ];

    cornerDefs.forEach(function(def) {
        // draggable:false — we handle all dragging via raw DOM events
        let h = L.marker(def.latlng, { icon: cornerIcon, draggable: false }).addTo(map);
        h._cornerId = def.id;

        // getElement() is valid immediately after addTo(map) — no need for 'add' event
        let el = h.getElement();
        if (!el) return;

        // Record anchor + ratio on mousedown (capture phase — runs before attach_raw_drag)
        el.addEventListener('mousedown', function() {
            let b = rectangle.getBounds();
            let ne = b.getNorthEast(), sw = b.getSouthWest();
            switch (h._cornerId) {
                case 'NE': _drag_anchor_ll = L.latLng(sw.lat, sw.lng); break;
                case 'SW': _drag_anchor_ll = L.latLng(ne.lat, ne.lng); break;
                case 'NW': _drag_anchor_ll = L.latLng(sw.lat, ne.lng); break;
                case 'SE': _drag_anchor_ll = L.latLng(ne.lat, sw.lng); break;
            }
            _drag_anchor_px = map.latLngToContainerPoint(_drag_anchor_ll);
            let selfPx = map.latLngToContainerPoint(h.getLatLng());
            let dx = Math.abs(selfPx.x - _drag_anchor_px.x);
            let dy = Math.abs(selfPx.y - _drag_anchor_px.y);
            _drag_ratio_px = dy < 1 ? 1 : dx / dy;
        }, true);

        attach_raw_drag(el,
            function onMove(px) {
                let ll = map.containerPointToLatLng(px);

                // Shift: constrain to original pixel aspect ratio
                if (_shift_held && _drag_anchor_px && _drag_ratio_px) {
                    let dx = px.x - _drag_anchor_px.x;
                    let dy = px.y - _drag_anchor_px.y;
                    if (Math.abs(dx) > 0.5 && Math.abs(dy) > 0.5) {
                        if (Math.abs(dx / dy) > _drag_ratio_px) {
                            dy = (dy < 0 ? -1 : 1) * Math.abs(dx) / _drag_ratio_px;
                        } else {
                            dx = (dx < 0 ? -1 : 1) * Math.abs(dy) * _drag_ratio_px;
                        }
                        ll = map.containerPointToLatLng(
                            L.point(_drag_anchor_px.x + dx, _drag_anchor_px.y + dy));
                    }
                }
                rectangle.setBounds(L.latLngBounds(_drag_anchor_ll, ll));
                update_fields_live();
            },
            function onDone() {
                create_corner_handles();
                create_edge_handles();
                update_corners_form();
            }
        );

        corner_handles.push(h);
    });
}

// Remove all custom edge handles
function remove_edge_handles() {
    edge_handles.forEach(function(h) { h.remove(); });
    edge_handles = [];
}

// Create custom N/S/E/W edge-midpoint drag handles.
function create_edge_handles() {
    remove_edge_handles();
    let b = rectangle.getBounds();
    let ne = b.getNorthEast();
    let sw = b.getSouthWest();
    let midLat = (ne.lat + sw.lat) / 2;
    let midLng = (ne.lng + sw.lng) / 2;

    const edgeIcon = L.divIcon({
        className: 'leaflet-middle-icon',
        iconSize:   [12, 12],
        iconAnchor: [6,  6]
    });

    const edgeDefs = [
        { id: 'N', latlng: L.latLng(ne.lat,  midLng) },
        { id: 'S', latlng: L.latLng(sw.lat,  midLng) },
        { id: 'E', latlng: L.latLng(midLat,  ne.lng) },
        { id: 'W', latlng: L.latLng(midLat,  sw.lng) }
    ];

    edgeDefs.forEach(function(def) {
        let h = L.marker(def.latlng, { icon: edgeIcon, draggable: false }).addTo(map);
        h._edgeId = def.id;

        // getElement() is valid immediately after addTo(map) — no need for 'add' event
        let el = h.getElement();
        if (!el) return;
        let edgeId = h._edgeId;

        attach_raw_drag(el,
            function onMove(px) {
                let ll = map.containerPointToLatLng(px);
                let cb = rectangle.getBounds();
                let cne = cb.getNorthEast(), csw = cb.getSouthWest();
                let newBounds;
                switch (edgeId) {
                    case 'N': newBounds = L.latLngBounds(csw, L.latLng(ll.lat, cne.lng)); break;
                    case 'S': newBounds = L.latLngBounds(L.latLng(ll.lat, csw.lng), cne); break;
                    case 'E': newBounds = L.latLngBounds(csw, L.latLng(cne.lat, ll.lng)); break;
                    case 'W': newBounds = L.latLngBounds(L.latLng(csw.lat, ll.lng), cne); break;
                }
                rectangle.setBounds(newBounds);
                update_fields_live();
            },
            function onDone() {
                create_corner_handles();
                create_edge_handles();
                update_corners_form();
            }
        );

        edge_handles.push(h);
    });
}

// Create an Earth Engine tile layer using the MapID
function create_overlay(MAPID, map) {
    const EE_MAP_PATH = 'https://earthengine.googleapis.com/v1';

    // For hi-res DEMs, don't attach the tile layer to the map when zoomed out past this
    // threshold — GEE would still have to compute enormously downsampled tiles, which is
    // very slow.  Removing the layer entirely suppresses all tile requests.
    const _minZoom = HIRES_DEMS[window.DEM_name] || 0;

    // Inject blink keyframe once
    if (!document.getElementById('hs-lamp-style')) {
        const s = document.createElement('style');
        s.id = 'hs-lamp-style';
        s.textContent = '@keyframes hs-blink { 0%,100%{opacity:1} 50%{opacity:0.2} }' +
                        '.hs-lamp-blink { animation: hs-blink 0.8s ease-in-out infinite; }';
        document.head.appendChild(s);
    }

    // Hillshade status indicator — reuse existing div if already in the map container
    let lamp = document.getElementById('hs-status-lamp');
    if (!lamp) {
        lamp = document.createElement('div');
        lamp.id = 'hs-status-lamp';
        Object.assign(lamp.style, {
            position: 'absolute', top: '10px', right: '10px', zIndex: '1000',
            cursor: 'default'
        });
        document.getElementById('map').appendChild(lamp);
    }

    function _setDot(bg, title, blink) {
        // Don't overwrite the rate-limit indicator while it's active
        if (window._hsRateLimitedUntil && Date.now() < window._hsRateLimitedUntil) return;
        // Remember the last real lamp state so the rate-limit timeout can restore it
        window._hsLastLampBg = bg;
        window._hsLastLampTitle = title;
        Object.assign(lamp.style, {
            width: '14px', height: '14px', borderRadius: '50%',
            border: '2px solid #444', boxShadow: '0 1px 4px rgba(0,0,0,0.5)',
            background: bg, padding: '', font: '', color: '', lineHeight: '', whiteSpace: ''
        });
        lamp.textContent = '';
        lamp.title = title;
        if (blink) lamp.classList.add('hs-lamp-blink');
        else lamp.classList.remove('hs-lamp-blink');
    }

    function _setZoomHint() {
        if (window._hsRateLimitedUntil && Date.now() < window._hsRateLimitedUntil) return;
        lamp.classList.remove('hs-lamp-blink');
        Object.assign(lamp.style, {
            width: 'auto', height: 'auto', borderRadius: '3px',
            border: '1px solid #333', boxShadow: '0 1px 4px rgba(0,0,0,0.4)',
            background: '#fff', color: '#000', font: 'bold 11px sans-serif',
            padding: '2px 6px', lineHeight: '16px', whiteSpace: 'nowrap'
        });
        lamp.innerHTML = `Zoom in to ${_minZoom} to inside<br>the boundary to see terrain`;
        lamp.title = `${window.DEM_name} has 1\u20135 m resolution \u2014 zoom to level ${_minZoom}+ to load terrain`;
    }

    _setDot('#888', 'Terrain: initializing', false);

    // Always read current slider value so zoom-in/out restores the user's chosen opacity.
    function _sliderOpacity() {
        const slider = document.getElementById('hillshade_transparency_slider');
        const v = slider ? parseFloat(slider.value) : (typeof transp !== 'undefined' ? transp : 20);
        return 1.0 - v / 100.0;
    }

    const overlay = L.tileLayer(`${EE_MAP_PATH}/${MAPID}/tiles/{z}/{x}/{y}`, {
        attribution: 'Google Earth Engine',
        opacity: _sliderOpacity(),
        maxNativeZoom: 18   // GEE doesn't serve tiles beyond zoom 18; Leaflet scales up from 18
    });

    let _t0 = Date.now();
    let _errCount = 0, _okCount = 0;

    overlay.on('loading', () => {
        _t0 = Date.now();
        _errCount = 0; _okCount = 0;
        _setDot('#f5c518', 'Terrain: loading tiles\u2026', true);
        browser_log(`tile loading started  zoom=${map.getZoom()}  mapid=${MAPID}`);
    });
    overlay.on('tileload',  (e) => {
        _okCount++;
        // Extract z/x/y from the tile URL (format: .../tiles/z/x/y)
        const _src = e.tile && e.tile.src ? e.tile.src : '';
        const _m = _src.match(/\/tiles\/([^?#]+)/);
        const _zxy = _m ? _m[1] : 'unknown';
        browser_log(`tile loaded  ${_zxy}  mapid=${MAPID}`);
    });
    overlay.on('load', () => {
        overlay.setOpacity(_sliderOpacity());
        if (_errCount === 0) {
            _setDot('#4caf50', 'Terrain: loaded OK', false);
        } else if (_okCount > 0) {
            _setDot('#ff9800', `Terrain: ${_okCount} tiles OK, ${_errCount} failed (edge of coverage?)`, false);
        } else {
            _setDot('#e53935', 'Terrain: all tiles failed \u2013 GEE quota exceeded?', false);
        }
        browser_log(`tile loading complete in ${((Date.now()-_t0)/1000).toFixed(1)}s  ok=${_okCount} errors=${_errCount}  mapid=${MAPID}`);
    });
    overlay.on('tileerror', (e) => { _errCount++;
        browser_log(`tile error: ${e.tile && e.tile.src ? e.tile.src.split('/tiles/')[1] : 'unknown'}  mapid=${MAPID}`); });

    // Add or remove the tile layer based on current zoom level.
    // Removing it entirely stops all GEE tile requests — no hidden background work.
    function _applyZoomState() {
        if (overlay._discarded) return;  // stale overlay — don't re-add it on top of the new one
        if (_minZoom > 0 && map.getZoom() < _minZoom) {
            if (map.hasLayer(overlay)) overlay.remove();
            _setZoomHint();
        } else {
            // Always restore opacity after zoom animation; otherwise a zoomstart
            // can leave an existing layer stuck at opacity 0 (invisible tiles).
            overlay.setOpacity(_sliderOpacity());
            if (!map.hasLayer(overlay)) {
                overlay.addTo(map);   // triggers 'loading' → yellow dot automatically
            }
        }
    }

    // Hide stale tiles during zoom animation, restore correct state after zoom settles
    map.on('zoomstart', () => {
        if (map.hasLayer(overlay)) overlay.setOpacity(0);
        browser_log(`zoom start: from z=${map.getZoom()}  center=${map.getCenter().lat.toFixed(4)},${map.getCenter().lng.toFixed(4)}  mapid=${MAPID}`);
    });
    map.on('zoomend', () => {
        browser_log(`zoom end:   to   z=${map.getZoom()}  center=${map.getCenter().lat.toFixed(4)},${map.getCenter().lng.toFixed(4)}  mapid=${MAPID}`);
        _applyZoomState();
    });

    // Massive pans can trigger tile churn without zoom events; make sure a prior
    // zoomstart opacity=0 state cannot persist after movement settles.
    map.on('moveend', () => {
        if (map.hasLayer(overlay)) {
            overlay.setOpacity(_sliderOpacity());
        }
    });

    _applyZoomState();   // set correct initial state without waiting for first zoom
    return overlay;
}

// Send a short log message to the server's quota.log for browser-side debugging
function browser_log(msg) {
    if (!window.BROWSER_LOG_ENABLED) return;
    fetch('/log', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({msg: msg})
    }).catch(() => {});  // fire-and-forget; silently ignore network errors
}

// Function to return an arc-degree distance in meters at a given latitude
function arcDegr_in_meter(latitude_in_degr) {
    let lat = (2.0 * Math.PI)/360.0 * latitude_in_degr;
    let m1 = 111132.954;
    let m2 = -559.822;
    let m3 = 1.175;
    let m4 = -0.0023;
    let p1 = 111412.84;
    let p2 = -93.5;
    let p3 = 0.118;

    let latlen = m1 + (m2 * Math.cos(2 * lat)) + (m3 * Math.cos(4 * lat)) + (m4 * Math.cos(6 * lat));
    let longlen = (p1 * Math.cos(lat)) + (p2 * Math.cos(3 * lat)) + (p3 * Math.cos(5 * lat));
    return [latlen, longlen];
}

// Create a centered LatLngBounds box
function make_center_box() {
    let bounds = map.getBounds();
    let topRight = bounds.getNorthEast();  
    let bottomLeft = bounds.getSouthWest();
    let c = bounds.getCenter();
    let cx = c.lng;
    let cy = c.lat;
    let nex = topRight.lng;
    let ney = topRight.lat;
    let swx = bottomLeft.lng;
    let swy = bottomLeft.lat;

    let box_size_x = (nex - swx) / 6.0;
    let box_size_y = (ney - swy) / 6.0;

    let box = L.latLngBounds(
        L.latLng(cy - box_size_y, cx - box_size_x),
        L.latLng(cy + box_size_y, cx + box_size_x)
    );
    return box;
}

// Set bounding box of rectangle so it's centered
function center_rectangle() {
    polygon.remove();
    let box = make_center_box();
    rectangle.setBounds(box);
    create_corner_handles();
    create_edge_handles();
    update_corners_form();
}

// Callback to update corner lat/lon in form to current rectangle
function update_corners_form(event) {
    let b = rectangle.getBounds();
    let trlat = b.getNorthEast().lat;
    let trlon = b.getNorthEast().lng;
    let bllat = b.getSouthWest().lat;
    let bllon = b.getSouthWest().lng;

    // Update GUI values
    document.getElementById('trlat2').value = trlat;
    document.getElementById('trlon2').value = trlon;
    document.getElementById('bllat2').value = bllat;
    document.getElementById('bllon2').value = bllon;

    // Also update hidden id values
    document.getElementById('trlat').value = trlat;
    document.getElementById('trlon').value = trlon;
    document.getElementById('bllat').value = bllat;
    document.getElementById('bllon').value = bllon;

    setApproxDEMResolution_meters();
    calcTileHeight();
    create_divison_lines();
    polygon.remove();
    $('#kml_file_name').html('Optional Polygon KML file: ');
}

// Triggered after manual change of box coords
function update_box(event) {
    // Read values from GUI
    let trlat = document.getElementById('trlat2').value;
    let trlon = document.getElementById('trlon2').value;
    let bllat = document.getElementById('bllat2').value;
    let bllon = document.getElementById('bllon2').value;

    // Update hidden id values
    document.getElementById('trlat').value = trlat;
    document.getElementById('trlon').value = trlon;
    document.getElementById('bllat').value = bllat;
    document.getElementById('bllon').value = bllon;

    // Make new bounds
    let newbounds = L.latLngBounds(
        L.latLng(bllat, bllon),
        L.latLng(trlat, trlon)
    );
    rectangle.setBounds(newbounds);
    create_corner_handles();
    create_edge_handles();
    polygon.remove();
    $('#kml_file_name').html('Optional Polygon KML file: ');
}

// Read corners, scale them by sc and update corners
function scale_box(scale_factor) {
    let sc = Number(scale_factor);

    let b = rectangle.getBounds();
    let n = b.getNorthEast().lat;
    let e = b.getNorthEast().lng;
    let s = b.getSouthWest().lat;
    let w = b.getSouthWest().lng;

    let c = b.getCenter();
    let cx = c.lng;
    let cy = c.lat;
    
    let hwidth = (w - e) / 2.0;
    let hheight = (n - s) / 2.0;

    // Scaled coords
    let esc = cx + (hwidth * sc); 
    let wsc = cx - (hwidth * sc);
    let nsc = cy + (hheight * sc);
    let ssc = cy - (hheight * sc);

    // Update rectangle bounds with new coords
    let bounds_scaled = L.latLngBounds(
        L.latLng(ssc, wsc),
        L.latLng(nsc, esc)
    );

    rectangle.setBounds(bounds_scaled);
    create_corner_handles();
    create_edge_handles();
    update_corners_form();

    document.getElementById('scale').value = "1.0";
}

// Calculate the approximate meter resolution of each pixel
function setApproxDEMResolution_meters() {
    let b = rectangle.getBounds();
    let trlat = b.getNorthEast().lat;
    let trlon = b.getNorthEast().lng;
    let bllat = b.getSouthWest().lat;
    let bllon = b.getSouthWest().lng;
    let print_res_mm = document.getElementById('options_print_resolution').value;

    if(print_res_mm <= 0){
        document.getElementById('DEMresolution').value = 'the same';
    }
    else{
        let tw_mm = document.getElementById('options_tile_width').value;
        let num_tiles_x = document.getElementById('options_numTiles_x').value;
        let num_cells_per_tile = tw_mm / print_res_mm;
        let total_cells = num_cells_per_tile * num_tiles_x;

        let lat_of_center = (trlat + bllat) / 2.0;
        let box_width_in_degr = Math.abs(trlon - bllon);
        let one_degr_in_m = arcDegr_in_meter(lat_of_center)[1];
        let box_width_in_m = box_width_in_degr * one_degr_in_m;

        let cell_resolution_meter = box_width_in_m / total_cells;
        cell_resolution_meter = Math.round(cell_resolution_meter * 100) / 100;
        document.getElementById('DEMresolution').value = cell_resolution_meter;

        if(cell_resolution_meter < document.getElementById('source_resolution').value){
            document.getElementById('DEMresolution').style.background = "yellow";
        }
        else{
            document.getElementById('DEMresolution').style.background = "";
        }
    }
}

function remove_divison_lines() {
    for (let i = 0; i < div_lines_x.length; i++) {
        div_lines_x[i].remove();
    }
    div_lines_x = [];

    for (let i = 0; i < div_lines_y.length; i++) {
        div_lines_y[i].remove();
    }
    div_lines_y = [];
}

function create_divison_lines(event) {
    remove_divison_lines();

    let bounds = rectangle.getBounds();
    let ne = bounds.getNorthEast();
    let sw = bounds.getSouthWest();
    
    // Calculate span manually (Leaflet doesn't have toSpan())
    let span = {
        lat: ne.lat - sw.lat,
        lng: ne.lng - sw.lng
    };

    let num_lines = document.getElementById('options_numTiles_x').value - 1;
    if(num_lines > 0){
        let width = span.lng / (num_lines + 1);
        for (let i = 0; i < num_lines; i++) {
            let x = sw.lng + (i+1) * width;
            let line_coords = [
                [ne.lat, x],
                [sw.lat, x]
            ];
            div_lines_x[i] = L.polyline(line_coords, {
                color: '#FF0000',
                opacity: 1.0,
                weight: 1
            });
            div_lines_x[i].addTo(map);
        }
    }

    num_lines = document.getElementById('options_numTiles_y').value - 1;
    if(num_lines > 0){
        let height = span.lat / (num_lines + 1);
        for (let i = 0; i < num_lines; i++) {
            let y = sw.lat + (i+1) * height;
            let line_coords = [
                [y, sw.lng],
                [y, ne.lng]
            ];
            div_lines_y[i] = L.polyline(line_coords, {
                color: '#FF0000',
                opacity: 1.0,
                weight: 1
            });
            div_lines_y[i].addTo(map);
        }
    }
}

// Update functions, called from HTML

// Shared helper: if in GeoTIFF mode, swap the hillshade overlay using the
// current DEM + terrain settings and return true (caller should NOT reload).
// Returns false when not in GeoTIFF mode so the caller can submit_for_reload.
function _refreshOverlayInGeotiffMode() {
    const _tok = document.getElementById('geotiff_token');
    if (!_tok || !_tok.value) return false;   // not in GeoTIFF mode
    const dem    = encodeURIComponent(window.DEM_name || document.getElementById('DEM_name').value);
    const hsazi  = (document.getElementById('hsazi2')  || {}).value || 315;
    const hselev = (document.getElementById('hselev2') || {}).value || 45;
    const gamma  = (document.getElementById('gamma2')  || {}).value || 1.0;
    fetch(`/get_mapid?DEM_name=${dem}&hsazi=${hsazi}&hselev=${hselev}&gamma=${gamma}`)
        .then(r => r.json())
        .then(data => {
            if (data.error) { console.warn('[geotiff] get_mapid error:', data.error); return; }
            if (overlay) overlay._discarded = true;  // prevent stale zoomend listener re-adding old layer
            if (overlay && map.hasLayer(overlay)) { overlay.remove(); }
            overlay = create_overlay(data.mapid, map);
        })
        .catch(err => console.warn('[geotiff] get_mapid fetch failed:', err));
    return true;
}

// Called when the DEM dropdown changes.
function onDEMChange(sel) {
    window.DEM_name = sel.value;
    SetDEM_name();
    if (_refreshOverlayInGeotiffMode()) return;
    submit_for_reload('GET');
}

// Called when the Sun direction dropdown changes.
function onHsaziChange(sel) {
    document.getElementById('hsazi').value = sel.value;
    if (_refreshOverlayInGeotiffMode()) return;
    submit_for_reload('GET');
}

// Called when the Sun angle dropdown changes.
function onHselevChange(sel) {
    updateHillshadeElevation(sel.value);
    if (_refreshOverlayInGeotiffMode()) return;
    submit_for_reload('GET');
}

// Called when the Gamma field is committed (Enter key).
function onGammaCommit(val) {
    updateGamma(val);
    if (_refreshOverlayInGeotiffMode()) return;
    submit_for_reload('GET');
}

function SetDEM_name() {
    document.getElementById('DEM_name').value = DEM_name;
    document.getElementById('DEM_name2').value = DEM_name;

    let res = "unknown resolution";
    switch(DEM_name){
        case "USGS/3DEP/10m_collection": res = "10"; break;
        case "NRCan/CDEM": res = "20"; break;
        case "AU/GA/AUSTRALIA_5M_DEM": res = "5"; break;
        case "MERIT/DEM/v1_0_3": res = "90"; break;
        case "JAXA/ALOS/AW3D30/V4_1": res = "30"; break;
        case "USGS/GMTED2010_FULL": res = "230"; break;
        case "USGS/GTOPO30": res = "1000"; break;
        case "CPOM/CryoSat2/ANTARCTICA_DEM": res = "1000"; break;
        case "NOAA/NGDC/ETOPO1": res = "2000"; break;
        case "IGN/RGE_ALTI/1M/2_0/FXX": res = "1"; break;
        case "UK/EA/ENGLAND_1M_TERRAIN/2022": res = "1"; break;
        case "USGS/3DEP/1m": res = "1"; break;
    }
    
    document.getElementById('source_resolution').value = parseInt(res);
    document.getElementById('source_resolution').innerHTML = res + " m";

    // Update the (DEM Info) link to point directly to the GEE catalog page for the selected DEM.
    const _base = 'https://developers.google.com/earth-engine/datasets/catalog/';
    let link;
    switch(DEM_name){
        case "USGS/3DEP/10m_collection":          link = _base + 'USGS_3DEP_10m_collection'; break;
        case "USGS/3DEP/1m":                      link = _base + 'USGS_3DEP_1m'; break;
        case "NRCan/CDEM":                         link = _base + 'NRCan_CDEM'; break;
        case "AU/GA/AUSTRALIA_5M_DEM":            link = _base + 'AU_GA_AUSTRALIA_5M_DEM'; break;
        case "MERIT/DEM/v1_0_3":                  link = _base + 'MERIT_DEM_v1_0_3'; break;
        case "JAXA/ALOS/AW3D30/V4_1":            link = _base + 'JAXA_ALOS_AW3D30_V4_1'; break;
        case "USGS/SRTMGL1_003":                  link = _base + 'USGS_SRTMGL1_003'; break;
        case "USGS/GMTED2010_FULL":               link = _base + 'USGS_GMTED2010'; break;
        case "USGS/GTOPO30":                      link = _base + 'USGS_GTOPO30'; break;
        case "CPOM/CryoSat2/ANTARCTICA_DEM":      link = _base + 'CPOM_CryoSat2_ANTARCTICA_DEM'; break;
        case "NOAA/NGDC/ETOPO1":                  link = _base + 'NOAA_NGDC_ETOPO1'; break;
        case "IGN/RGE_ALTI/1M/2_0/FXX":          link = _base + 'IGN_RGE_ALTI_1M_2_0'; break;
        case "UK/EA/ENGLAND_1M_TERRAIN/2022":     link = _base + 'UK_EA_ENGLAND_1M_TERRAIN_2022'; break;
        default: link = 'https://developers.google.com/earth-engine/datasets/tags/elevation-topography';
    }
    const _demLinkEl = document.getElementById('DEM_link');
    if (_demLinkEl) _demLinkEl.href = link;
}

// Initialize all Terrain Settings controls from server-provided values
// so they persist across hillshade refreshes.
function init_terrain_settings() {
    SetDEM_name();

    const _transp = Number(window.transp);
    const _gamma = Number(window.gamma);
    const _hsazi = Number(window.hsazi);
    const _hselev = Number(window.hselev);

    const _safeTransp = Number.isFinite(_transp) ? _transp : 20;
    const _safeGamma = Number.isFinite(_gamma)
        ? (Number.isInteger(_gamma) ? _gamma.toFixed(1) : String(_gamma))
        : '1.0';
    const _safeHsazi = Number.isFinite(_hsazi) ? _hsazi : 315;
    const _safeHselev = Number.isFinite(_hselev) ? _hselev : 45;

    updateTransparency(_safeTransp);
    updateGamma(_safeGamma);

    const _hsazi2 = document.getElementById('hsazi2');
    if (_hsazi2) _hsazi2.value = String(_safeHsazi);

    const _hselev2 = document.getElementById('hselev2');
    if (_hselev2) _hselev2.value = String(_safeHselev);

    // Keep hidden reload/export fields in sync with visible controls.
    const _hsaziHidden = document.getElementById('hsazi');
    if (_hsaziHidden) _hsaziHidden.value = String(_safeHsazi);

    const _hselevHidden = document.getElementById('hselev');
    if (_hselevHidden) _hselevHidden.value = String(_safeHselev);

    const _maptype = document.getElementById('maptype');
    if (_maptype) _maptype.value = current_basemap;
}

// Set opacity of hillshade as inverse of transparency given
function updateTransparency(transparency_pct) {
    let op = 1.0 - transparency_pct / 100.0;
    if (overlay) {
        overlay.setOpacity(op);
    }
    document.getElementById('hillshade_transparency_slider').value = transparency_pct;
    document.getElementById('transp').value = transparency_pct;
    document.getElementById('transp3').value = transparency_pct;
}

// Update gamma in both places
function updateGamma(val) {
    document.getElementById('gamma').value = val;
    document.getElementById('gamma2').value = val;
    document.getElementById('gamma3').value = val;
}

// Update hillshade elevation(angle above horizon) and adjust gamma
function updateHillshadeElevation(elev) {
    document.getElementById('hselev').value = elev;
    document.getElementById('hselev2').value = elev;
    switch(Number(elev)) {
        case 55: updateGamma(0.3); break;
        case 45: updateGamma(1.0); break;
        case 35: updateGamma(1.2); break;
        case 25: updateGamma(1.5); break;
        case 10: updateGamma(2.5); break;
        case 5: updateGamma(4.5); break;
        default: alert(elev + " is bad!");
    }
}

// Update the hidden ids in reload form
function update_options_hidden() {
    document.getElementById('tilewidth').value = document.getElementById('options_tile_width').value;
    document.getElementById('ntilesx').value = document.getElementById('options_numTiles_x').value;
    document.getElementById('ntilesy').value = document.getElementById('options_numTiles_y').value;
    document.getElementById('printres').value = document.getElementById('options_print_resolution').value;
    document.getElementById('basethick').value = document.getElementById('options_base_thickness').value;
    document.getElementById('zscale').value = document.getElementById('options_z_scale').value;
    document.getElementById('fileformat').value = document.getElementById('options_fileformat').value;
    document.getElementById('manual').value = document.getElementById('options_manual').value;
    document.getElementById('polyURL').value = document.getElementById('options_polyURL').value;

    document.getElementById('maptype').value = current_basemap;
    document.getElementById('maptype3').value = current_basemap;
    document.getElementById('gamma').value = document.getElementById('gamma2').value;
    document.getElementById('transp').value = document.getElementById('hillshade_transparency_slider').value;
    document.getElementById('hsazi3').value = document.getElementById('hsazi2').value;
    document.getElementById('hselev3').value = document.getElementById('hselev2').value;

    document.getElementById('hsazi').value = document.getElementById('hsazi2').value;
    document.getElementById('hselev').value = document.getElementById('hselev2').value;
}

// Update the print option values in the GUI from the global vars
function init_print_options() {
    document.getElementById('options_tile_width').value = tilewidth;
    document.getElementById('options_numTiles_x').value = ntilesx;
    document.getElementById('options_numTiles_y').value = ntilesy;
    document.getElementById('options_print_resolution').value = printres;
    document.getElementById('options_base_thickness').value = basethick;
    document.getElementById('options_z_scale').value = zscale;
    document.getElementById('options_fileformat').value = fileformat;
    document.getElementById('options_manual').value = manual;
    document.getElementById('options_polyURL').value = polyURL; 
    document.getElementById('warning').value = warning; 
}

// Called on idle (after map pan/zoom), sets current lat, lon and zoom
function saveMapSettings() {
    let c = map.getCenter();
    
    document.getElementById('map_lat').value = c.lat;
    document.getElementById('map_lon').value = c.lng;
    document.getElementById('map_zoom').value = map.getZoom(); 

    document.getElementById('map_lat3').value = c.lat;
    document.getElementById('map_lon3').value = c.lng;
    document.getElementById('map_zoom3').value = map.getZoom(); 
}

// Client-side hillshade refresh rate limiter.
// Tracks timestamps of recent submits; if NUM_REFRESH_PER_MINUTE is set and the
// rolling 60-second count is exceeded, blinks the terrain lamp red instead of submitting,
// then automatically retries as soon as the oldest timestamp ages out of the 60 s window.
// Timestamps are stored in sessionStorage so they survive the full-page reload that
// submit_for_reload() triggers — an in-memory array would reset on every submit.
const _HS_RATE_KEY = 'hs_refresh_timestamps';
function _checkRefreshRateLimit() {
    if (!window.NUM_REFRESH_PER_MINUTE) return true; // throttling disabled
    // A new attempt cancels any pending auto-retry (user acted before it fired).
    if (window._hsPendingRetryTimer) {
        clearTimeout(window._hsPendingRetryTimer);
        window._hsPendingRetryTimer = null;
    }
    const _now = Date.now();
    // Load, prune, and save the sliding window from sessionStorage
    let _ts = [];
    try { _ts = JSON.parse(sessionStorage.getItem(_HS_RATE_KEY) || '[]'); } catch(e) {}
    _ts = _ts.filter(t => _now - t < 60000); // keep only last 60 seconds
    if (_ts.length >= window.NUM_REFRESH_PER_MINUTE) {
        // Rate exceeded — show slowly-blinking amber and schedule an auto-retry.
        window._hsRateLimitCount = (window._hsRateLimitCount || 0) + 1;
        const _msUntilFree = Math.max(_ts[0] + 60000 - _now, 100);
        // Block _setDot/_setZoomHint from overwriting the amber until the retry fires.
        window._hsRateLimitedUntil = _now + _msUntilFree;
        const _lamp = document.getElementById('hs-status-lamp');
        if (_lamp) {
            Object.assign(_lamp.style, {
                width: '14px', height: '14px', borderRadius: '50%',
                border: '2px solid #444', boxShadow: '0 1px 4px rgba(0,0,0,0.5)',
                background: '#ff9800',
                padding: '', font: '', color: '', lineHeight: '', whiteSpace: '',
                animationDuration: '1s'   // slower than the default 0.8 s
            });
            _lamp.textContent = '';
            _lamp.title = `Auto-reloading new terrain soon\u2026 (${window._hsRateLimitCount} attempt${window._hsRateLimitCount > 1 ? 's' : ''} queued)`;
            _lamp.classList.add('hs-lamp-blink'); // stays on until page reloads
        }
        window._hsPendingRetryTimer = setTimeout(() => {
            window._hsPendingRetryTimer = null;
            submit_for_reload('GET');
        }, _msUntilFree);
        return false;
    }
    window._hsRateLimitCount = 0; // reset on a successful pass
    _ts.push(_now);
    try { sessionStorage.setItem(_HS_RATE_KEY, JSON.stringify(_ts)); } catch(e) {}
    return true;
}

// Updates hidden fields and submits a form
function submit_for_reload(trans_method) {
    if (!_checkRefreshRateLimit()) return;
    const viewport = map.getBounds();
    const vpne = viewport.getNorthEast();
    const vpsw = viewport.getSouthWest();
    document.getElementById('vp_trlat').value = vpne.lat;
    document.getElementById('vp_trlon').value = vpne.lng;
    document.getElementById('vp_bllat').value = vpsw.lat;
    document.getElementById('vp_bllon').value = vpsw.lng;
    const bounds = rectangle.getBounds();
    const ne = bounds.getNorthEast();
    const sw = bounds.getSouthWest();

    if(ne.lat < vpne.lat && ne.lng < vpne.lng &&
       sw.lat > vpsw.lat && sw.lng > vpsw.lng){
        // Fully inside
    }
    else{
        document.getElementById('warning').value = 
            "Warning: your red area selection box was at least partially outside the \
            map viewport when you clicked on Export. This could be OK but maybe \
            you forgot to click on the Re-center box button?";
    }

    saveMapSettings();
    update_options_hidden();

    let f = document.forms["reloadform"];
    f.method = trans_method;
    f.submit();
}

// Calculate tile height from given mm width and red box ratio
function calcTileHeight() {
    let tw = document.getElementById('options_tile_width').value;
    document.getElementById('tilewidth').value = tw;
    let bounds = rectangle.getBounds();
    let n = bounds.getNorthEast().lat;
    let s = bounds.getSouthWest().lat;
    let center_lat = (n + s) / 2.0;
    let degr_in_m = arcDegr_in_meter(center_lat);
    
    // Calculate span manually
    let span_lat = n - s;
    let span_lng = bounds.getNorthEast().lng - bounds.getSouthWest().lng;
    
    let hm = span_lat * degr_in_m[0];
    let wm = span_lng * degr_in_m[1];

    let hw_in_meter_ratio = hm / wm;
    let th = tw * hw_in_meter_ratio;

    let tile_height_rounded = parseInt(th * 10) / 10;
    document.getElementById('options_tile_height').value = th;
    document.getElementById('options_tile_height').innerHTML = tile_height_rounded + "&nbsp mm";
}

// Return bounds of polygon in kml file or null on parse error
function processKMLFile(xmlfile) {
    if (!xmlfile || !xmlfile.length) {
        $('#kml_file_name').html("Error: file is empty or unreadable!");
        return [null, null];
    }
    {
        let xmlDoc = null;
        try {
            xmlDoc = $.parseXML(xmlfile);
        }
        catch(e) {
            $('#kml_file_name').html("Error: file could not be parsed!");
            return [null, null];
        }

        let $xml = $(xmlDoc);
        if (typeof xmlDoc === 'undefined') {
            $('#kml_file_name').html("Error: file could not be parsed!");
            return [null, null];
        } else {
            let coords = $xml.find("coordinates").text();

            coords = coords.replace(/\t/g, '');
            coords = coords.replace(/\n/g, '');
            coords = coords.trim();

            coords = coords.split(" ");

            if (coords.length < 3) {
                alert("Error: KML file does not contain polygon (need >2 coordinates)!");
                return [null, null];
            }

            let xcoords = [];
            let ycoords = [];
            let llcoords = [];
            for (let i=0; i < coords.length; i++) {
                let c = coords[i].split(",");
                xcoords.push(c[0]);
                ycoords.push(c[1]);
                llcoords.push([c[1], c[0]]); // Leaflet uses [lat, lng]
            }

            xcoords = xcoords.map(Number);
            ycoords = ycoords.map(Number);

            let xmax = Math.max(...xcoords);
            let ymax = Math.max(...ycoords);
            let xmin = Math.min(...xcoords);
            let ymin = Math.min(...ycoords);

            let bounds = L.latLngBounds(
                L.latLng(ymin, xmin),
                L.latLng(ymax, xmax)
            );
            
            return [bounds, llcoords];
        }
    }
}
