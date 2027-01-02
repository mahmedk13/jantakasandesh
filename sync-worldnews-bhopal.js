#!/usr/bin/env node
require('dotenv').config();

const ImageKit = require('imagekit');
const sharp = require('sharp');
const { generateSlug } = require('./models/News');
const wordpress = require('./lib/wordpress');

const API_URL = 'https://api.worldnewsapi.com/search-news';
const TIME_ZONE = 'Asia/Kolkata';
const SITE_URL = (process.env.SITE_URL || 'https://voiceofkranti.com').replace(/\/$/, '');
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const RESULT_LIMIT = 20;
const MAX_RETRIES = 3;
const MAX_RETRY_WAIT_MS = 3 * 60 * 1000;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

const imagekit = process.env.IMAGEKIT_PUBLIC_KEY
    && process.env.IMAGEKIT_PRIVATE_KEY
    && process.env.IMAGEKIT_URL_ENDPOINT
    ? new ImageKit({
        publicKey: process.env.IMAGEKIT_PUBLIC_KEY,
        privateKey: process.env.IMAGEKIT_PRIVATE_KEY,
        urlEndpoint: process.env.IMAGEKIT_URL_ENDPOINT,
    })
    : null;

const CRIME_TERMS = [
    'अपराध', 'हत्या', 'चोरी', 'डकैती', 'दुष्कर्म', 'बलात्कार', 'गिरफ्तार',
    'लूट', 'पुलिस', 'आरोपी', 'crime', 'murder', 'theft', 'robbery', 'police',
];
const NAIDUNIA_PAGE_CHROME = /Jagran Josh|Her Zindagi|Onlymyhealth|Vishvas News|राज्य चुनें|नईदुनिया ट्रेंडिंग|समृद्ध उत्तराखंड|मध्य प्रदेश\+|उत्तर प्रदेश\+|टेक्नोलॉजी\+|ताजा खबरें\+|Move to Naidunia APP|Edited By\s*:|Publish Date\s*:|Updated Date\s*:|को पसंदीदा स्रोत बनाएं/i;

function istDateParts(date) {
    const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: TIME_ZONE,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
    }).formatToParts(date);
    return Object.fromEntries(parts.filter(part => part.type !== 'literal').map(part => [part.type, part.value]));
}

function formatApiDate(date) {
    return date.toISOString().slice(0, 19).replace('T', ' ');
}

function getIstDayWindow(now = new Date()) {
    const { year, month, day } = istDateParts(now);
    const dateKey = `${year}-${month}-${day}`;
    const startUtc = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)) - IST_OFFSET_MS);
    const endUtc = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day) + 1) - IST_OFFSET_MS);
    const previousStartUtc = new Date(startUtc.getTime() - 24 * 60 * 60 * 1000);
    const previousDateParts = istDateParts(new Date(startUtc.getTime() - 1));
    return {
        dateKey,
        previousDateKey: `${previousDateParts.year}-${previousDateParts.month}-${previousDateParts.day}`,
        startUtc,
        endUtc,
        earliestPublishDate: formatApiDate(previousStartUtc),
        latestPublishDate: formatApiDate(endUtc),
    };
}

function parsePublishDate(value) {
    if (!value) return null;
    const raw = String(value).trim();
    const utcTimestamp = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2})?$/.test(raw)
        ? `${raw.replace(' ', 'T')}Z`
        : raw;
    const date = new Date(utcTimestamp);
    return Number.isNaN(date.getTime()) ? null : date;
}

function isSameIstDay(date, dateKey) {
    if (!date || Number.isNaN(date.getTime())) return false;
    const parts = istDateParts(date);
    return `${parts.year}-${parts.month}-${parts.day}` === dateKey;
}

function isCurrentOrPreviousIstDay(date, dateKey) {
    if (!date || Number.isNaN(date.getTime())) return false;
    const [year, month, day] = dateKey.split('-').map(Number);
    const previousDateKey = new Date(Date.UTC(year, month - 1, day) - 24 * 60 * 60 * 1000)
        .toISOString()
        .slice(0, 10);
    const parts = istDateParts(date);
    const publishedDateKey = `${parts.year}-${parts.month}-${parts.day}`;
    return publishedDateKey === dateKey || publishedDateKey === previousDateKey;
}

function decodeCodePoint(value, radix = 10) {
    const codePoint = parseInt(value, radix);
    return Number.isInteger(codePoint) && codePoint >= 0 && codePoint <= 0x10ffff
        ? String.fromCodePoint(codePoint)
        : ' ';
}

function decodeHtmlEntities(value) {
    return String(value || '')
        .replace(/&nbsp;|&#160;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&#39;|&apos;/gi, "'")
        .replace(/&#(\d+);/g, (_, n) => decodeCodePoint(n))
        .replace(/&#x([0-9a-f]+);/gi, (_, n) => decodeCodePoint(n, 16))
        .replace(/&[a-z]+;/gi, ' ');
}

function cleanText(value) {
    if (typeof value !== 'string') return '';
    return decodeHtmlEntities(value)
        .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
        .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/(?:p|div|li|h[1-6]|blockquote)>/gi, '\n\n')
        .replace(/<[^>]+>/g, '')
        .replace(/&quot;\s*,\s*&quot;category&quot;:[\s\S]*$/i, '')
        .replace(/"\s*,\s*"category"\s*:\s*\{[\s\S]*$/i, '')
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n[ \t]+/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

function normalizeHeading(heading) {
    return String(heading || '')
        .toLowerCase()
        .replace(/[^\u0900-\u097fa-z0-9\s]/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 60);
}

function normalizeLink(link) {
    try {
        const url = new URL(link);
        url.hash = '';
        for (const key of [...url.searchParams.keys()]) {
            if (/^(utm_.+|gclid|fbclid)$/i.test(key)) url.searchParams.delete(key);
        }
        url.searchParams.sort();
        return url.toString().replace(/\/$/, '');
    } catch {
        return String(link || '').trim();
    }
}

function cleanArticleText(value, heading) {
    let text = cleanText(value);
    const cleanHeading = cleanText(heading);
    if (cleanHeading) {
        const headingIndex = text.toLocaleLowerCase().indexOf(cleanHeading.toLocaleLowerCase());
        if (headingIndex >= 0) text = text.slice(headingIndex + cleanHeading.length);
    }

    return text
        .replace(/\bBy\s+[^.\n]*?(?=\s*Edited By\s*:|\s*Publish Date\s*:|\n|$)/gi, ' ')
        .replace(/\bEdited By\s*:\s*[^.\n]*?(?=\s*Publish Date\s*:|\n|$)/gi, ' ')
        .replace(/\b(?:Publish|Updated) Date\s*:\s*[^\n]*/gi, ' ')
        .replace(/को पसंदीदा स्रोत बनाएं|Move to Naidunia APP/gi, ' ')
        .replace(/Jagran Josh|Her Zindagi|Onlymyhealth|Vishvas News/gi, ' ')
        .replace(/(?:^|\n)\s*(?:राज्य चुनें|नईदुनिया ट्रेंडिंग|समृद्ध उत्तराखंड|मध्य प्रदेश\+|उत्तर प्रदेश\+|टेक्नोलॉजी\+|ताजा खबरें\+)\s*(?=\n|$)/gi, '\n')
        .replace(/(?:^|\n)\s*यह भी पढ़ें\s*[-–:].*$/gim, '')
        .replace(/(?:^|\n)\s*एक क्लिक पर पढ़ें[\s\S]*$/i, '')
        .replace(/(?:^|\n)\s*Tags:\s*[\s\S]*$/i, '')
        .replace(/(?:^|\n)\s*(?:Published by|Updated|Link Copied|Trending Videos|Next Article|Please wait\.\.\.|ऐप में पढ़ें|फ्री ई-पेपर|अपना शहर चुनें).*$/gim, '')
        .replace(/(?:^|\n)\s*(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun),?\s+\d{1,2}\s+[A-Za-z]{3,9}\s+\d{4}[^\n]*/gim, '')
        .replace(/Add as a preferred source on google/gi, '')
        .replace(/सबसे विश्वसनीय Hindi News वेबसाइट[\s\S]*$/i, '')
        .replace(/हम डाटा संग्रह टूल्स[\s\S]*$/i, '')
        .replace(/(?:^|\n)\s*(?:Dhirendra Singh|संवाद न्यूज एजेंसी, मैनपुरी)\s*(?=\n|$)/gi, '')
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n[ \t]+/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

function hasPageChrome(value) {
    return NAIDUNIA_PAGE_CHROME.test(String(value || ''));
}

function buildArticleContent(summary, text, heading) {
    const cleanSummary = cleanArticleText(summary, heading);
    const cleanArticle = cleanArticleText(text, heading);
    if (!cleanArticle) return cleanSummary;
    if (!cleanSummary) return cleanArticle;

    const normalizedArticle = cleanArticle.toLowerCase().replace(/\s+/g, ' ');
    const normalizedSummary = cleanSummary.toLowerCase().replace(/\s+/g, ' ');
    return normalizedArticle.includes(normalizedSummary)
        ? cleanArticle
        : `${cleanSummary}\n\n${cleanArticle}`;
}

function getSourceName(item, articleUrl) {
    const source = item.source;
    if (typeof source === 'string' && source.trim()) return source.trim();
    if (source && typeof source === 'object') {
        const name = source.name || source.title || source.domain;
        if (typeof name === 'string' && name.trim()) return name.trim();
    }
    try {
        return new URL(articleUrl).hostname.replace(/^www\./i, '');
    } catch {
        return 'World News API';
    }
}

function getImageUrl(item) {
    const image = item.image || item.image_url || item.thumbnail;
    const candidate = typeof image === 'string'
        ? image
        : image && typeof image === 'object'
            ? image.url
            : Array.isArray(item.images)
                ? item.images[0]
                : '';
    try {
        const url = new URL(candidate);
        return ['http:', 'https:'].includes(url.protocol) ? url.toString() : '';
    } catch {
        return '';
    }
}

function categoryFor(title, content) {
    // Classify from the headline only. Body text often contains unrelated crime/politics keywords.
    const text = cleanText(String(title || '')).toLowerCase();
    const has = terms => terms.some(term => text.includes(term));

    // Specific editorial subjects take priority over geography.
    if (has(['हत्या', 'हत्याकांड', 'मर्डर', 'दुष्कर्म', 'बलात्कार', 'अपहरण', 'लूट', 'डकैती', 'चोरी', 'फायरिंग', 'गोलीबारी', 'आत्महत्या', 'ठगी', 'धोखाधड़ी', 'साइबर अपराध', 'साइबर ठगी', 'फरार कैदी', 'नशे का कारोबार', 'rape', 'murder', 'robbery', 'theft', 'kidnap', 'assault', 'fraud', 'cyber crime', 'crime'])) return 'crime';
    if (has(['चुनाव', 'विधानसभा', 'लोकसभा', 'कांग्रेस', 'भाजपा', 'सरकार गठन', 'मंत्री', 'मुख्यमंत्री', 'उपमुख्यमंत्री', 'राजनीति', 'राजनैतिक', 'राजनीतिक', 'सांसद', 'विधायक', 'politics', 'election', 'minister', 'chief minister'])) return 'rajniti';
    if (has(['क्रिकेट', 'फुटबॉल', 'हॉकी', 'खेल', 'खिलाड़ी', 'मैच', 'टूर्नामेंट', 'आईपीएल', 'world cup', 'cricket', 'football', 'sports'])) return 'khel';
    if (has(['फिल्म', 'अभिनेता', 'अभिनेत्री', 'बॉलीवुड', 'हॉलीवुड', 'टीवी शो', 'मनोरंजन', 'वेब सीरीज', 'सिनेमा', 'movie', 'actor', 'actress', 'entertainment'])) return 'manoranjan';
    if (has(['शेयर बाजार', 'निफ्टी', 'सेंसेक्स', 'कारोबार', 'व्यापार', 'बिजनेस', 'उद्योग', 'निवेश', 'महंगाई', 'बैंक', 'business', 'market', 'economy', 'stock'])) return 'vyapar';
    if (has(['अमेरिका', 'अमरीका', 'चीन', 'पाकिस्तान', 'नेपाल', 'बांग्लादेश', 'श्रीलंका', 'रूस', 'यूक्रेन', 'इजराइल', 'ईरान', 'विदेश', 'अंतरराष्ट्रीय', 'संयुक्त राष्ट्र', 'international', 'world news'])) return 'videsh';
    if (has(['भोपाल', 'bpl'])) return 'bhopal';
    if (has(['मध्य प्रदेश', 'मध्यप्रदेश', 'एमपी', 'इंदौर', 'जबलपुर', 'ग्वालियर', 'उज्जैन', 'रीवा', 'सतना', 'सागर', 'खंडवा', 'देवास', 'नर्मदापुरम', 'mp '])) return 'rajya';
    return 'desh';
}

function delay(milliseconds) {
    return new Promise(resolve => setTimeout(resolve, milliseconds));
}

function retryAfterMilliseconds(value) {
    if (!value) return null;
    if (/^\d+(?:\.\d+)?$/.test(value.trim())) return Math.ceil(Number(value) * 1000);
    const retryAt = Date.parse(value);
    return Number.isNaN(retryAt) ? null : Math.max(0, retryAt - Date.now());
}

function logQuota(response) {
    const used = response.headers.get('x-api-quota-used');
    const left = response.headers.get('x-api-quota-left');
    if (used !== null || left !== null) {
        console.log(`World News API quota: used=${used || 'unknown'}, left=${left || 'unknown'}`);
    }
}

async function fetchWithRetry(url, apiKey) {
    for (let attempt = 0; ; attempt++) {
        let response;
        try {
            response = await fetch(url, {
                headers: {
                    'x-api-key': apiKey,
                    Accept: 'application/json',
                },
                signal: AbortSignal.timeout(20000),
            });
        } catch (error) {
            if (attempt >= MAX_RETRIES) {
                throw new Error(`World News API request failed after retries: ${error.message}`);
            }
            const waitMs = Math.min(5000 * (2 ** attempt), MAX_RETRY_WAIT_MS);
            console.warn(`World News API network error; retrying in ${Math.ceil(waitMs / 1000)}s.`);
            await delay(waitMs);
            continue;
        }

        logQuota(response);
        if (response.ok) return response;
        await response.body?.cancel().catch(() => {});
        if (response.status === 402) {
            throw new Error('World News API daily point quota is exhausted (HTTP 402); no retry attempted.');
        }

        const isRateLimited = response.status === 429;
        const isTemporaryServerError = response.status >= 500 && response.status <= 599;
        if (!isRateLimited && !isTemporaryServerError) {
            throw new Error(`World News API returned HTTP ${response.status}; check the API key, request, and plan.`);
        }

        const quotaLeftHeader = response.headers.get('x-api-quota-left');
        const quotaLeft = quotaLeftHeader === null ? Number.NaN : Number(quotaLeftHeader);
        if (isRateLimited && Number.isFinite(quotaLeft) && quotaLeft <= 0) {
            throw new Error('World News API reports no quota remaining (HTTP 429); no retry attempted.');
        }
        if (attempt >= MAX_RETRIES) {
            throw new Error(`World News API returned HTTP ${response.status} after ${attempt + 1} attempts.`);
        }

        const requestedWait = isRateLimited
            ? retryAfterMilliseconds(response.headers.get('retry-after'))
            : null;
        const waitMs = requestedWait === null
            ? (isRateLimited ? 30000 * (attempt + 1) : 2000 * (attempt + 1))
            : requestedWait;
        if (waitMs > MAX_RETRY_WAIT_MS) {
            throw new Error(`World News API returned HTTP ${response.status} with Retry-After beyond the safe wait; this run stopped without retrying.`);
        }

        console.warn(`World News API returned HTTP ${response.status}; retrying in ${Math.ceil(waitMs / 1000)}s.`);
        await delay(waitMs);
    }
}

async function fetchWorldNews(apiKey) {
    const url = new URL(API_URL);
    url.search = new URLSearchParams({
        text: 'Bhopal OR "Madhya Pradesh" OR crime OR murder',
        language: 'hi',
        sort: 'publish-time',
        'sort-direction': 'DESC',
        number: String(RESULT_LIMIT),
    });

    const response = await fetchWithRetry(url, apiKey);
    let data;
    try {
        data = await response.json();
    } catch {
        throw new Error('World News API returned invalid JSON.');
    }
    if (!data || !Array.isArray(data.news)) {
        throw new Error('World News API response did not contain a news array.');
    }
    return data.news;
}

async function readImageResponse(response) {
    const contentLength = Number(response.headers.get('content-length'));
    if (Number.isFinite(contentLength) && contentLength > MAX_IMAGE_BYTES) {
        throw new Error('Image exceeds the upload size limit.');
    }
    const chunks = [];
    let totalBytes = 0;
    for await (const chunk of response.body) {
        totalBytes += chunk.length;
        if (totalBytes > MAX_IMAGE_BYTES) {
            await response.body.cancel().catch(() => {});
            throw new Error('Image exceeds the upload size limit.');
        }
        chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks, totalBytes);
}

async function uploadImage(imageUrl, fileName) {
    if (!imageUrl || !imagekit) return imageUrl;
    try {
        const imageResponse = await fetch(imageUrl, {
            headers: {
                'User-Agent': 'Mozilla/5.0 (compatible; VoiceOfKrantiNewsImporter/1.0)',
                Accept: 'image/*',
            },
            signal: AbortSignal.timeout(15000),
        });
        if (!imageResponse.ok || !imageResponse.headers.get('content-type')?.startsWith('image/')) {
            console.warn('Image download failed; retaining the provider image URL.');
            return imageUrl;
        }
        const imageBuffer = await readImageResponse(imageResponse);
        const compressed = await sharp(imageBuffer)
            .rotate()
            .resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true })
            .jpeg({ quality: 85, mozjpeg: true })
            .toBuffer();
        const uploaded = await imagekit.upload({
            file: compressed,
            fileName,
            folder: 'news',
            useUniqueFileName: true,
        });
        return uploaded.url || imageUrl;
    } catch (error) {
        console.warn(`Image upload failed (${error.message}); retaining the provider image URL.`);
        return imageUrl;
    }
}

function buildCandidates(items, dateKey) {
    const seenLinks = new Set();
    const seenHeadings = new Set();
    const candidates = [];

    for (const item of items) {
        const heading = typeof item.title === 'string' ? item.title.trim() : '';
        const rssLink = typeof item.url === 'string' ? item.url.trim() : '';
        const date = parsePublishDate(item.publish_date);
        if (!heading || !rssLink || !date || !isCurrentOrPreviousIstDay(date, dateKey)) continue;
        if (!/^https?:\/\//i.test(rssLink)) continue;

        const headingNorm = normalizeHeading(heading);
        const normalizedLink = normalizeLink(rssLink);
        if (!headingNorm || seenHeadings.has(headingNorm) || seenLinks.has(normalizedLink)) continue;
        seenHeadings.add(headingNorm);
        seenLinks.add(normalizedLink);

        const summary = typeof item.summary === 'string' ? item.summary : '';
        const text = typeof item.text === 'string' ? item.text : '';
        const content = buildArticleContent(summary, text, heading);
        if (!content) continue;
        const plainContentLength = cleanText(content).replace(/\\s+/g, ' ').trim().length;
        if (plainContentLength < 800) {
            console.log(`Skipped short World News story (${plainContentLength}/800 chars): ${heading.substring(0, 70)}`);
            continue;
        }
        const imageUrl = getImageUrl(item);
        candidates.push({
            heading,
            headingNorm,
            content,
            full: Boolean(cleanArticleText(text, heading)),
            category: categoryFor(heading, content),
            author: 'JKS News Desk',
            photos: imageUrl ? [imageUrl] : [],
            date,
            views: 0,
            rssLink,
            rssSource: getSourceName(item, rssLink),
            formattedDate: new Intl.DateTimeFormat('hi-IN', {
                timeZone: TIME_ZONE,
                year: 'numeric',
                month: 'long',
                day: 'numeric',
            }).format(date),
            isOriginal: false,
        });
    }
    return candidates;
}

function toWordPressHtml(value) {
    const text = String(value || '').replace(/\r\n?/g, '\n').trim();
    if (!text) return '';
    // Keep valid source formatting; otherwise create paragraphs from actual line breaks.
    if (/<\/?(?:p|br|strong|b|em|i|u|h[2-4]|ul|ol|li|blockquote|a)\b[^>]*>/i.test(text)) {
        return text
            .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
            .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
            .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
            .replace(/javascript:/gi, '');
    }
    return text
        .split(/\n\s*\n/)
        .map(paragraph => paragraph.trim())
        .filter(Boolean)
        .map(paragraph => '<p>' + escapeHtml(paragraph).replace(/\n/g, '<br>') + '</p>')
        .join('\n');
}

async function verifyPublicOgImage(postUrl, expectedImageUrl) {
    if (!postUrl || !expectedImageUrl) throw new Error('Cannot verify WhatsApp preview without a public post URL and image URL.');
    const expectedFile = (() => {
        try { return new URL(expectedImageUrl).pathname.split('/').pop().toLowerCase(); }
        catch { return ''; }
    })();
    if (!expectedFile) throw new Error('Featured image URL is invalid.');

    let lastError;
    for (let attempt = 1; attempt <= 3; attempt++) {
        try {
            const response = await fetch(postUrl, {
                headers: {
                    'User-Agent': 'WhatsApp/2.0 (compatible; VoiceOfKrantiPreviewCheck/1.0)',
                    Accept: 'text/html',
                },
                signal: AbortSignal.timeout(20000),
            });
            if (!response.ok) throw new Error(`Public article returned HTTP ${response.status}.`);
            const html = await response.text();
            const match = html.match(/<meta\b(?=[^>]*\bproperty=["']og:image["'])(?=[^>]*\bcontent=["']([^"']+)["'])[^>]*>/i)
                || html.match(/<meta\b(?=[^>]*\bcontent=["']([^"']+)["'])(?=[^>]*\bproperty=["']og:image["'])[^>]*>/i);
            const imageUrl = match?.[1] || '';
            let actualFile = '';
            try { actualFile = new URL(imageUrl, postUrl).pathname.split('/').pop().toLowerCase(); } catch {}
            if (actualFile === expectedFile) return imageUrl;
            throw new Error(`Public og:image did not match uploaded image (expected ${expectedFile}, got ${actualFile || 'missing'}).`);
        } catch (error) {
            lastError = error;
            if (attempt < 3) await delay(2500 * attempt);
        }
    }
    throw new Error(`WhatsApp preview image verification failed for ${postUrl}: ${lastError?.message || 'unknown error'}`);
}

async function importCandidates(candidates) {
    const token = await wordpress.getAccessToken();
    const cleaned = 0;
    if (!candidates.length) return { imported: 0, duplicates: 0, cleaned, stories: [] };

    const stories = [];
    let duplicates = 0;
    for (let index = 0; index < candidates.length; index++) {
        const article = candidates[index];
        const slug = generateSlug(article.heading);
        const existing = await wordpress.findPostBySlug(token, slug);
        if (existing) {
            duplicates++;
            console.log(`Skipped duplicate in WordPress: ${article.heading} (${slug})`);
            continue;
        }

        // A World News article must not be published without a WordPress-hosted
        // featured image. Upload the provider image directly to WordPress so
        // og:image never depends on an expiring/blocked third-party image host.
        if (!article.photos[0]) {
            console.warn(`Skipped "${article.heading}": World News API supplied no usable image; refusing an image-less publish.`);
            continue;
        }

        const imageFileName = `vok-worldnews-${slug}-${Date.now()}-${index}.jpg`;
        let media;
        try {
            media = await wordpress.uploadMedia(token, article.photos[0], imageFileName);
        } catch (error) {
            console.error(`Skipped "${article.heading}": WordPress featured-image upload failed: ${error.message}`);
            continue;
        }
        const featuredImageId = Number(media.ID);
        if (!Number.isInteger(featuredImageId) || featuredImageId <= 0 || !media.URL) {
            console.error(`Skipped "${article.heading}": WordPress did not confirm a valid featured image ID and URL.`);
            continue;
        }

        const categoryIds = {
            crime: 1365, rajniti: 1364, desh: 1362, videsh: 1363,
            khel: 1368, manoranjan: 1369, vyapar: 1367, rajya: 1359, bhopal: 1360,
            indore: 1361, itihas: 1366, 'dharm-sanskriti': 1370, 'vishesh-report': 1371,
        };
        const categoryId = categoryIds[article.category] || categoryIds.desh;
        const post = await wordpress.createPost(token, {
            title: article.heading,
            slug,
            content: toWordPressHtml(article.content),
            excerpt: article.content.slice(0, 280),
            status: 'publish',
            categories: [categoryId],
            date: article.date.toISOString(),
            featured_image: featuredImageId,
            featured_image_url: media.URL,
        });

        const postUrl = post.URL || post.url || '';
        const responseImageId = Number(post.featured_image_ID || post.featured_image_id || 0);
        if (responseImageId && responseImageId !== featuredImageId) {
            throw new Error(`WordPress returned a different featured image for "${article.heading}" (expected ${featuredImageId}, got ${responseImageId}).`);
        }
        if (!postUrl) {
            const saved = await wordpress.findPostBySlug(token, slug);
            if (!saved || !(saved.featured_image || saved.featured_image_ID || saved.featured_image_id)) {
                throw new Error(`WordPress did not confirm a published URL and featured image for "${article.heading}".`);
            }
        }

        const previewImageUrl = await verifyPublicOgImage(postUrl, media.URL);
        console.log(`Published to WordPress with verified WhatsApp og:image: ${article.heading} [${article.category}] image=${featuredImageId} ${previewImageUrl}`);
        stories.push({
            title: post.title || article.heading,
            slug: post.slug || slug,
            url: postUrl,
            source: article.rssSource,
            category: article.category,
        });
    }
    return { imported: stories.length, duplicates, cleaned, stories };
}

function escapeHtml(value) {
    return String(value == null ? '' : value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

async function sendReport({ imported, duplicates, cleaned, stories, error }) {
    const apiKey = process.env.RESEND_API_KEY;
    if (!apiKey) {
        console.warn('RESEND_API_KEY is not set; no World News email report sent.');
        return;
    }

    const now = new Date().toLocaleString('en-IN', {
        timeZone: TIME_ZONE,
        hour12: false,
    });
    const subject = `World News Bhopal Fetch | ${now}`;
    const siteUrl = escapeHtml(SITE_URL);
    const storyRows = stories.map((story, index) => `
      <tr>
        <td style="padding:6px 12px;color:#6b7280">${index + 1}</td>
        <td style="padding:6px 12px">${escapeHtml(story.title)}</td>
        <td style="padding:6px 12px;color:#6b7280">${escapeHtml(story.source)}</td>
        <td style="padding:6px 12px;color:#6b7280">${escapeHtml(story.category)}</td>
        <td style="padding:6px 12px"><a href="${escapeHtml(story.url || (siteUrl + '/' + encodeURIComponent(story.slug) + '/'))}">${escapeHtml(story.url || (siteUrl + '/' + encodeURIComponent(story.slug) + '/'))}</a></td>
      </tr>`).join('');
    const status = error
        ? `Failed: ${escapeHtml(error instanceof Error ? error.message : String(error))}`
        : 'Success';
    const html = `
<div style="font-family:sans-serif;max-width:900px;color:#111">
  <h2 style="color:#1d4ed8;margin-bottom:4px">World News Bhopal Import</h2>
  <p style="color:#6b7280;margin-top:0">${escapeHtml(now)} IST</p>
  <p><strong>Status:</strong> ${status}</p>
  <p><strong>New articles:</strong> ${Number(imported) || 0}
     &nbsp; <strong>Duplicates:</strong> ${Number(duplicates) || 0}
     &nbsp; <strong>Existing articles cleaned:</strong> ${Number(cleaned) || 0}</p>
  ${stories.length ? `
  <table border="1" cellspacing="0" style="border-collapse:collapse;font-size:13px;width:100%;border-color:#e5e7eb">
    <thead><tr style="background:#f8fafc">
      <th style="padding:6px 12px;text-align:left">#</th>
      <th style="padding:6px 12px;text-align:left">Title</th>
      <th style="padding:6px 12px;text-align:left">Source</th>
      <th style="padding:6px 12px;text-align:left">Category</th>
      <th style="padding:6px 12px;text-align:left">Article</th>
    </tr></thead>
    <tbody>${storyRows}</tbody>
  </table>` : '<p>No new stories imported.</p>'}
</div>`;

    try {
        const response = await fetch('https://api.resend.com/emails', {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${apiKey}`,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({
                from: 'World News Bhopal <onboarding@resend.dev>',
                to: ['mahmedk13@gmail.com'],
                subject,
                html,
            }),
            signal: AbortSignal.timeout(10000),
        });
        if (!response.ok) {
            console.warn(`World News email report failed: HTTP ${response.status}.`);
            return;
        }
        console.log('World News email report sent to mahmedk13@gmail.com.');
    } catch (sendError) {
        console.warn(`World News email report request failed: ${String(sendError)}`);
    }
}

async function main() {
    const apiKey = process.env.WORLDNEWS_API_KEY;
    if (!apiKey) throw new Error('WORLDNEWS_API_KEY is not set; add it as a GitHub Actions secret.');
    // WordPress is the sole destination; no MongoDB connection is used.

    const window = getIstDayWindow();
    console.log(`Fetching up to ${RESULT_LIMIT} Hindi stories matching Bhopal, Madhya Pradesh, crime, or murder (latest first).`);
    const items = await fetchWorldNews(apiKey);
    const candidates = buildCandidates(items, window.dateKey);
    console.log(`API results: ${items.length}; today/yesterday import candidates: ${candidates.length}.`);

    const result = await importCandidates(candidates);
    console.log(`World News import complete: ${result.imported} imported, ${result.duplicates} duplicates, ${result.cleaned} existing articles cleaned.`);
    await sendReport({ ...result, error: null });
}

if (require.main === module) {
    main().catch(async error => {
        console.error(`World News import failed: ${error.message}`);
        await sendReport({ imported: 0, duplicates: 0, cleaned: 0, stories: [], error });
        process.exitCode = 1;
    });
}

module.exports = {
    buildArticleContent,
    buildCandidates,
    cleanArticleText,
    fetchWithRetry,
    getIstDayWindow,
    hasPageChrome,
    isCurrentOrPreviousIstDay,
    isSameIstDay,
    normalizeHeading,
    parsePublishDate,
    sendReport,
};
