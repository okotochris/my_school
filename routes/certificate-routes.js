// npm install puppeteer
const puppeteer = require('puppeteer');
const express = require('express');
const SchoolProfile = require('../schema/schoolProfile');
const StudentProfile = require('../schema/studentProfile');
const isAuthenticated = require('../utility/authenticated');

const router = express.Router();


/* =========================================================
   Puppeteer browser (started once, reused by every download)
========================================================= */

let browserPromise = null;

function getBrowser() {
    if (!browserPromise) {
        browserPromise = puppeteer
            .launch({
                headless: true,
                args: ['--no-sandbox', '--disable-setuid-sandbox'] // needed on most Linux hosts
            })
            .then(browser => {
                browser.on('disconnected', () => { browserPromise = null; });
                return browser;
            })
            .catch(error => {
                browserPromise = null;
                throw error;
            });
    }
    return browserPromise;
}

async function closeBrowser() {
    if (browserPromise) {
        const browser = await browserPromise.catch(() => null);
        if (browser) await browser.close();
    }
}
process.on('SIGINT', async () => { await closeBrowser(); process.exit(0); });
process.on('SIGTERM', async () => { await closeBrowser(); process.exit(0); });


/* =========================================================
   Helpers
========================================================= */

const VALID_TEMPLATE = /^template-[1-5]$/;      // template-1 ... template-5

function renderView(app, view, data) {
    return new Promise((resolve, reject) => {
        app.render(view, data, (error, html) => (error ? reject(error) : resolve(html)));
    });
}

function safeFileName(text) {
    return String(text).replace(/[^a-z0-9]+/gi, '-').replace(/^-+|-+$/g, '').toLowerCase();
}

// Case-insensitive exact match, so "NURSERY 3", "Nursery 3" and "nursery 3" all match
function classMatcher(className) {
    const escaped = className.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`^${escaped}$`, 'i');
}


/* =========================================================
   Registers the preview page + PDF download for one certificate type

   `classes` is a list in order of preference. The first class that has
   students is used; the next one is only tried when the one before it is empty.
   The wording on the certificate (three years / six years) does not change
   when the fallback class is used.
========================================================= */

function registerCertificateRoutes(router, config) {
    const {
        pagePath,         // preview page URL
        downloadPath,     // PDF download URL
        classes,          // e.g. [{ name: 'NURSERY 3' }, { name: 'NURSERY 2' }]
        viewFolder,       // folder inside /views
        templateField,    // field on the school profile that stores the chosen template
        defaultTemplate,  // used when the school has not chosen one
        pageTitle,
        fileSuffix        // used in the downloaded file name
    } = config;

    // Finds the students of the first class that is not empty
    async function findStudents(schoolName) {
        for (const item of classes) {
            const students = await StudentProfile.find({
                schoolName,
                class: classMatcher(item.name)
            }).sort({ fullname: 1 }).lean();

            if (students.length > 0) {
                return { students, className: item.name };
            }
        }

        // Nothing found in any of them
        return { students: [], className: classes[0].name };
    }

    // requestedTemplate comes from ?template=template-3 (Preview button), and is only
    // used when it is one of the five real templates
    async function loadData(schoolName, requestedTemplate) {
        const school = await SchoolProfile.findOne({ schoolName }).lean();
        if (!school) return null;

        const found = await findStudents(schoolName);

        const saved = VALID_TEMPLATE.test(school[templateField]) ? school[templateField] : defaultTemplate;
        const template = VALID_TEMPLATE.test(requestedTemplate) ? requestedTemplate : saved;

        return { school, template, requested: VALID_TEMPLATE.test(requestedTemplate), ...found };
    }

    // ---------- Preview page (with Print + Download PDF buttons) ----------
    router.get(pagePath, isAuthenticated, async (req, res) => {
        try {
            const data = await loadData(req.session.school, req.query.template);
            if (!data) {
                return res.status(404).send('School profile not found');
            }

            res.render(`${viewFolder}/${data.template}`, {
                school: data.school,
                students: data.students,
                className: data.className,
                title: pageTitle,
                // keep the previewed template on the PDF download too
                downloadUrl: data.requested ? `${downloadPath}?template=${data.template}` : downloadPath
            });
        } catch (error) {
            console.error(`Error loading ${pageTitle}:`, error);
            res.status(500).send(`Could not load ${pageTitle.toLowerCase()}`);
        }
    });

    // ---------- PDF download ----------
    router.get(downloadPath, isAuthenticated, async (req, res) => {
        let page;

        try {
            const data = await loadData(req.session.school, req.query.template);

            if (!data) {
                return res.status(404).json({ message: 'School profile not found.' });
            }
            if (data.students.length === 0) {
                const names = classes.map(item => item.name).join(' or ');
                return res.status(404).json({ message: `No ${names} students found.` });
            }

            // forPdf: true hides the toolbar/buttons in the template
            const html = await renderView(req.app, `${viewFolder}/${data.template}`, {
                school: data.school,
                students: data.students,
                className: data.className,
                title: pageTitle,
                forPdf: true
            });

            const browser = await getBrowser();
            page = await browser.newPage();

            // networkidle0 waits for the logo, passport and signature images to load
            await page.setContent(html, { waitUntil: 'networkidle0', timeout: 60000 });
            await page.emulateMediaType('print');

            const pdf = Buffer.from(await page.pdf({
                preferCSSPageSize: true,   // uses @page { size: A4 landscape } from the template
                printBackground: true      // keeps borders, colors and the seal
            }));

            const fileName = `${safeFileName(data.school.schoolName)}-${fileSuffix}.pdf`;

            res.set({
                'Content-Type': 'application/pdf',
                'Content-Disposition': `attachment; filename="${fileName}"`,
                'Content-Length': pdf.length,   // lets the browser show real download progress
                'Cache-Control': 'no-store'
            });

            res.end(pdf);
        } catch (error) {
            console.error(`Error generating ${pageTitle} PDF:`, error);

            if (!res.headersSent) {
                res.status(500).json({ message: 'Could not generate the PDF. Please try again.' });
            }
        } finally {
            if (page) await page.close().catch(() => {});
        }
    });
}


/* =========================================================
   SAVE TEMPLATE  (PATCH /admin/save-template)
   Body: { type: 'nursery' | 'basic' | 'jss', templateName: 'template-3' }
========================================================= */

const TEMPLATE_FIELDS = {
    nursery: 'nurseryCertificateTemplate',
    basic: 'basicCertificateTemplate',
    jss: 'jssCertificateTemplate'
};

router.patch('/admin/save-template', isAuthenticated, async (req, res) => {
    try {
        const { type, templateName } = req.body;
        const schoolName = req.session.school;

        if (!schoolName) {
            return res.status(400).json({ message: 'School information is missing.' });
        }

        const field = TEMPLATE_FIELDS[type];
        if (!field) {
            return res.status(400).json({ message: 'Invalid certificate type.' });
        }

        // The template name is used to build a view path, so only the five real names are allowed
        if (!VALID_TEMPLATE.test(templateName)) {
            return res.status(400).json({ message: 'Invalid template.' });
        }

        const result = await SchoolProfile.updateOne(
            { schoolName },
            { $set: { [field]: templateName } }
        );

        if (result.matchedCount === 0) {
            return res.status(404).json({ message: 'School profile not found.' });
        }

        res.json({ message: 'Template updated successfully.' });
    } catch (error) {
        console.error('Error saving template:', error);
        res.status(500).json({ message: 'An error occurred while saving the template.' });
    }
});


/* =========================================================
   Certificate types
========================================================= */

// NURSERY 3 first, NURSERY 2 only if there are no NURSERY 3 students
//   -> views/nurseryCertificateTemplates/template-N.ejs
registerCertificateRoutes(router, {
    pagePath: '/admin/nursery-certificate',
    downloadPath: '/admin/nursery-certificate/download',
    classes: [
        { name: 'NURSERY 3' },
        { name: 'NURSERY 2' }
    ],
    viewFolder: 'nurseryCertificateTemplates',
    templateField: 'nurseryCertificateTemplate',
    defaultTemplate: 'template-2',
    pageTitle: 'Nursery Certificate',
    fileSuffix: 'nursery-certificates'
});

// BASIC 6 first, BASIC 5 only if there are no BASIC 6 students
//   -> views/basicCertificateTemplates/template-N.ejs
registerCertificateRoutes(router, {
    pagePath: '/admin/basic-certificate',
    downloadPath: '/admin/basic6-certificate/download',
    classes: [
        { name: 'BASIC 6' },
        { name: 'BASIC 5' }
    ],
    viewFolder: 'basicCertificateTemplates',
    templateField: 'basicCertificateTemplate',
    defaultTemplate: 'template-4',
    pageTitle: 'Basic Certificate',
    fileSuffix: 'basic-certificates'
});

// JSS 3 first, JSS 2 only if there are no JSS 3 students
//   -> views/jssCertificateTemplates/template-N.ejs
registerCertificateRoutes(router, {
    pagePath: '/admin/jss-certificate',
    downloadPath: '/admin/jss-certificate/download',
    classes: [
        { name: 'JSS 3' },
        { name: 'JSS 2' }
    ],
    viewFolder: 'jssCertificateTemplates',
    templateField: 'jssCertificateTemplate',
    defaultTemplate: 'template-1',
    pageTitle: 'JSS Certificate',
    fileSuffix: 'jss-certificates'
});


module.exports = router;