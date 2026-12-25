// ==UserScript==
// @name         Vinted - Image Downloader
// @namespace    http://tampermonkey.net/
// @version      1.0.1
// @description  Downloads item images from Vinted listings as JPG. Includes a "Download All" ZIP button and individual save buttons.
// @author       NightMean
// @match        *://*.vinted.sk/items/*
// @match        *://*.vinted.cz/items/*
// @match        *://*.vinted.pl/items/*
// @match        *://*.vinted.at/items/*
// @match        *://*.vinted.de/items/*
// @match        *://*.vinted.com/items/*
// @match        *://*.vinted.co.uk/items/*
// @match        *://*.vinted.fr/items/*
// @match        *://*.vinted.nl/items/*
// @icon         https://www.google.com/s2/favicons?sz=64&domain=vinted.com
// @require      https://cdn.jsdelivr.net/npm/fflate@0.8.2/umd/index.js
// @require      https://cdnjs.cloudflare.com/ajax/libs/FileSaver.js/2.0.5/FileSaver.min.js
// @grant        GM_xmlhttpRequest
// @grant        GM_addStyle
// @connect      vinted.net
// ==/UserScript==

(function () {
    'use strict';

    // Basic styling for the buttons
    GM_addStyle(`
        .vinted-dl-all-btn {
            position: fixed;
            bottom: 20px;
            right: 20px;
            background-color: #007782; /* Vinted signature teal */
            color: white;
            border: none;
            border-radius: 8px;
            padding: 12px 20px;
            font-size: 16px;
            font-weight: 600;
            cursor: pointer;
            box-shadow: 0 4px 6px rgba(0,0,0,0.1);
            z-index: 9999;
            transition: background-color 0.2s, transform 0.1s;
        }
        .vinted-dl-all-btn:hover {
            background-color: #005f68;
        }
        .vinted-dl-all-btn:active {
            transform: scale(0.95);
        }
        .vinted-dl-all-btn:disabled {
            background-color: #7abcc2;
            cursor: not-allowed;
            transform: none;
        }
        
        .vinted-save-single-btn {
            position: absolute;
            top: 10px;
            left: 10px;
            background-color: rgba(255, 255, 255, 0.9);
            color: #007782;
            border: 1px solid #007782;
            border-radius: 4px;
            padding: 6px 10px;
            font-size: 12px;
            font-weight: bold;
            cursor: pointer;
            z-index: 100;
            transition: background-color 0.2s;
        }
        .vinted-save-single-btn:hover {
            background-color: #007782;
            color: white;
        }
    `);

    // Helper: Safely generate valid filename stripping diacritics
    function sanitizeFilename(name) {
        // Strip diacritics/accents (e.g. š -> s, á -> a)
        let clean = name.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
        // Replace invalid Windows/Mac filename characters and spaces with underscores
        clean = clean.replace(/[<>:"/\\|?*\s]/g, '_');
        // Replace multiple consecutive underscores with a single one
        clean = clean.replace(/_+/g, '_').trim();
        return clean;
    }

    // Helper: Extract metadata (Brand and Item Name) from JSON-LD
    function getItemMetadata() {
        let meta = { brand: 'Vinted', name: 'Item' };
        try {
            const scripts = document.querySelectorAll('script[type="application/ld+json"]');
            for (let script of scripts) {
                const data = JSON.parse(script.textContent);
                // Look for the Product schema
                if (data['@type'] === 'Product' || (Array.isArray(data['@type']) && data['@type'].includes('Product'))) {
                    const brand = data.brand?.name || 'Vinted';
                    const name = data.name || 'Item';
                    meta = {
                        brand: sanitizeFilename(brand),
                        name: sanitizeFilename(name)
                    };
                    return meta;
                }
            }
        } catch (e) {
            console.error('Vinted Downloader: Error parsing JSON-LD', e);
        }

        // Fallback
        const h1 = document.querySelector('h1');
        if (h1) meta.name = sanitizeFilename(h1.innerText);
        return meta;
    }

    // Vinted hashes its CSS class names on every build, so only data-testid attributes are safe to select on.
    const GRID_IMAGES = 'img[data-testid^="item-photo-"]';
    const LIGHTBOX = '[data-testid="image-carousel"]';
    const LIGHTBOX_IMAGES = 'img[data-testid^="image-carousel-image"]';
    const LIGHTBOX_SHOWN_IMAGE = 'img[data-testid="image-carousel-image-shown"]';
    // The page shows at most this many photos; the rest are behind a "+ N" overlay
    const GRID_LIMIT = 5;

    // Helper: Join the Next.js data chunks that Vinted embeds in inline scripts
    function getPageData() {
        let data = '';
        for (const script of document.scripts) {
            const match = script.textContent.match(/^self\.__next_f\.push\((\[.*\])\)\s*;?\s*$/s);
            if (!match) continue;
            try {
                const chunk = JSON.parse(match[1])[1];
                if (typeof chunk === 'string') data += chunk;
            } catch (e) {
                console.warn('Vinted Downloader: Skipped an unreadable page data chunk', e);
            }
        }
        return data;
    }

    // Helper: Parse the JSON array that starts at the given position
    function parseArrayAt(text, start) {
        const tokens = /"(?:[^"\\]|\\.)*"|[[\]]/g;
        tokens.lastIndex = start;
        let depth = 0;
        let token;
        while ((token = tokens.exec(text))) {
            if (token[0] === '[') depth++;
            if (token[0] === ']' && --depth === 0) {
                return JSON.parse(text.slice(start, tokens.lastIndex));
            }
        }
        return null;
    }

    // Helper: Page data can contain raw seller text, so only accept URLs on Vinted's image hosts
    function isVintedImageUrl(url) {
        try {
            const { protocol, hostname } = new URL(url);
            return protocol === 'https:' && hostname.endsWith('.vinted.net');
        } catch (e) {
            return false;
        }
    }

    // Helper: Get all photo URLs of this listing from the page data, or null if they are not there
    function getPhotoUrlsFromPageData(knownUrl) {
        const data = getPageData();
        const key = '"photos":';
        let at = -1;
        while ((at = data.indexOf(`${key}[`, at + 1)) !== -1) {
            try {
                const urls = parseArrayAt(data, at + key.length)?.map(photo => photo.url);
                // The page also embeds other listings; ours is the one with the photo that is on screen
                if (urls?.includes(knownUrl) && urls.every(isVintedImageUrl)) return urls;
            } catch (e) {
                console.warn('Vinted Downloader: Skipped an unreadable photo list', e);
            }
        }
        return null;
    }

    // Helper: Get all image URLs. Each URL is signed for its exact size, so it must be used unchanged.
    function getImageUrls() {
        const gridUrls = Array.from(document.querySelectorAll(GRID_IMAGES), img => img.src);
        const lightboxUrls = Array.from(document.querySelectorAll(`${LIGHTBOX} ${LIGHTBOX_IMAGES}`), img => img.src);

        const pageDataUrls = getPhotoUrlsFromPageData(gridUrls[0]);
        const urls = pageDataUrls || (lightboxUrls.length ? lightboxUrls : gridUrls);
        return {
            urls: Array.from(new Set(urls)),
            mayBeIncomplete: !pageDataUrls && !lightboxUrls.length && gridUrls.length >= GRID_LIMIT
        };
    }

    // Helper: Convert Image URL to JPG Data Blob
    function fetchAndConvertImage(url) {
        return new Promise((resolve, reject) => {
            if (!isVintedImageUrl(url)) {
                return reject(new Error('Unexpected image address'));
            }
            GM_xmlhttpRequest({
                method: 'GET',
                url: url,
                anonymous: true, // Photos are public, so do not send cookies
                responseType: 'blob',
                onload: function (response) {
                    if (response.status !== 200) {
                        return reject(new Error(`Failed to download image (HTTP ${response.status})`));
                    }

                    const blob = response.response;
                    const img = new Image();
                    img.crossOrigin = "Anonymous"; // Crucial for drawing remote images to canvas
                    img.onload = () => {
                        const canvas = document.createElement('canvas');
                        canvas.width = img.width;
                        canvas.height = img.height;
                        const ctx = canvas.getContext('2d');

                        // Fill white background in case of transparency
                        ctx.fillStyle = '#FFFFFF';
                        ctx.fillRect(0, 0, canvas.width, canvas.height);

                        ctx.drawImage(img, 0, 0);

                        canvas.toBlob((jpgBlob) => {
                            resolve(jpgBlob);
                        }, 'image/jpeg', 0.95);
                    };
                    img.onerror = reject;

                    const urlCreator = window.URL || window.webkitURL;
                    const imageUrl = urlCreator.createObjectURL(blob);
                    img.src = imageUrl;
                },
                onerror: () => reject(new Error('Failed to download image (network error or blocked by the userscript manager)'))
            });
        });
    }

    // Download Single Image
    async function downloadSingleImage(url, index) {
        try {
            const meta = getItemMetadata();
            const fileName = `${meta.brand} - ${meta.name} ${index}.jpg`;

            const jpgBlob = await fetchAndConvertImage(url);
            saveAs(jpgBlob, fileName);
        } catch (e) {
            console.error('Vinted Downloader: Failed to save the image.', e);
            alert(`Vinted Downloader: Failed to save the image. Error: ${e.message}`);
        }
    }

    // Download All Images as ZIP (Synchronous via fflate to bypass CSP)
    async function downloadAllAsZip() {
        const btn = document.querySelector('.vinted-dl-all-btn');
        if (btn) {
            btn.disabled = true;
            btn.innerText = 'Preparing...';

            try {
                const { urls, mayBeIncomplete } = getImageUrls();
                if (urls.length === 0) {
                    alert('Vinted Downloader: No images found on this page. Vinted might have changed their page structure or image URLs.');
                    return;
                }

                const meta = getItemMetadata();
                const folderName = `${meta.brand} - ${meta.name}`;

                // We use fflate to build the ZIP safely on identical thread.
                const zipData = {};

                for (let i = 0; i < urls.length; i++) {
                    btn.innerText = `Downloading ${i + 1} / ${urls.length}...`;
                    const jpgBlob = await fetchAndConvertImage(urls[i]);
                    const data = new Uint8Array(await jpgBlob.arrayBuffer());

                    const fileName = `${folderName}/${meta.brand} - ${meta.name} ${i + 1}.jpg`;
                    zipData[fileName] = data;
                }

                btn.innerText = 'Creating ZIP...';

                // level 0 = STORE (no compression needed for JPGs, and it's lightning fast)
                const zipped = fflate.zipSync(zipData, { level: 0 });
                const zipBlob = new Blob([zipped], { type: 'application/zip' });
                saveAs(zipBlob, `${folderName}.zip`);

                if (mayBeIncomplete) {
                    alert(`Vinted Downloader: Only the ${urls.length} photos shown on the page were saved. If the listing has more, open a photo and use "Save JPG" for the rest.`);
                }

            } catch (e) {
                console.error('Vinted Downloader: Error downloading all images.', e);
                alert(`Vinted Downloader: An error occurred while downloading the images. Error: ${e.message}`);
            } finally {
                btn.innerText = 'Download All Images';
                btn.disabled = false;
            }
        }
    }

    // Inject a "Save" button into the fullscreen lightbox
    function injectSingleSaveButton() {
        const lightbox = document.querySelector(LIGHTBOX);
        if (!lightbox || lightbox.querySelector('.vinted-save-single-btn')) return;

        // All photos share one container and only the current one is visible
        const container = lightbox.querySelector(LIGHTBOX_IMAGES)?.parentElement;
        if (!container) return;

        const btn = document.createElement('button');
        btn.className = 'vinted-save-single-btn';
        btn.innerText = 'Save JPG';

        btn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();

            // Look up the photo on click, because the user can move between photos
            const images = Array.from(lightbox.querySelectorAll(LIGHTBOX_IMAGES));
            const shown = lightbox.querySelector(LIGHTBOX_SHOWN_IMAGE);
            if (!shown) {
                alert('Vinted Downloader: Could not find the current photo. Vinted might have changed their page structure.');
                return;
            }
            downloadSingleImage(shown.src, images.indexOf(shown) + 1);
        });

        container.appendChild(btn);
    }

    // Main UI Injection
    function injectUI() {
        // Prevent double injection
        if (document.querySelector('.vinted-dl-all-btn')) return;

        // "Download All" button
        const dlAllBtn = document.createElement('button');
        dlAllBtn.className = 'vinted-dl-all-btn';
        dlAllBtn.innerText = 'Download All Images';
        dlAllBtn.addEventListener('click', downloadAllAsZip);
        document.body.appendChild(dlAllBtn);
    }

    // Since Vinted uses React/SPA, we observe DOM mutations to inject buttons when new images load
    const observer = new MutationObserver(() => {
        // Throttle slightly to avoid processing too often
        requestAnimationFrame(() => {
            injectUI();
            injectSingleSaveButton();
        });
    });

    observer.observe(document.body, { childList: true, subtree: true });

    // Initial injection attempt
    window.addEventListener('load', injectUI);
    // Also try immediately in case the page is already loaded
    setTimeout(injectUI, 1000);

})();
