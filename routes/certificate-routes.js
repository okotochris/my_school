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
========================================================= */

function registerCertificateRoutes(router, config) {
    const {
        pagePath,         // preview page URL
        downloadPath,     // PDF download URL
        className,        // value stored in student.class
        viewFolder,       // folder inside /views
        templateField,    // field on the school profile that stores the chosen template
        defaultTemplate,  // used when the school has not chosen one
        pageTitle,
        fileSuffix        // used in the downloaded file name
    } = config;

    async function loadData(schoolName) {
        const school = await SchoolProfile.findOne({ schoolName }).lean();
        if (!school) return null;

        const students = await StudentProfile.find({
            schoolName,
            class: classMatcher(className)
        }).sort({ fullname: 1 }).lean();

        return {
            school,
            students,
            template: school[templateField] || defaultTemplate
        };
    }

    // ---------- Preview page (with Print + Download PDF buttons) ----------
    router.get(pagePath, isAuthenticated, async (req, res) => {
        try {
            const data = await loadData(req.session.school);
            if (!data) {
                return res.status(404).send('School profile not found');
            }

            res.render(`${viewFolder}/${data.template}`, {
                school: data.school,
                students: data.students,
                title: pageTitle,
                downloadUrl: downloadPath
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
            const data = await loadData(req.session.school);

            if (!data) {
                return res.status(404).json({ message: 'School profile not found.' });
            }
            if (data.students.length === 0) {
                return res.status(404).json({ message: `No ${className} students found.` });
            }

            // forPdf: true hides the toolbar/buttons in the template
            const html = await renderView(req.app, `${viewFolder}/${data.template}`, {
                school: data.school,
                students: data.students,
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

//SAVE TEMPLATE 

router.patch('/admin/save-template', isAuthenticated, async (req, res) => {
    try {
        const { type, templateName } = req.body;
        const schoolName = req.session.school;

        if (!schoolName) {
            return res.status(400).json({ message: 'School information is missing.' });
        }

        const school = await SchoolProfile.findOne({ schoolName });

        if (!school) {
            return res.status(404).json({ message: 'School profile not found.' });
        }

        if (type === 'nursery') {
            school.nurseryCertificateTemplate = templateName;
        } else if (type === 'basic') {
            school.basicCertificateTemplate = templateName;
        } else {
            return res.status(400).json({ message: 'Invalid certificate type.' });
        }

        await school.save();
        res.json({ message: 'Template updated successfully.' });
    } catch (error) {
        console.error('Error saving template:', error);
        res.status(500).json({ message: 'An error occurred while saving the template.' });
    }
});

/* =========================================================
   Certificate types
========================================================= */

// NURSERY 3  ->  views/nurseryCertificateTemplates/template-N.ejs
registerCertificateRoutes(router, {
    pagePath: '/admin/nursery-certificate',
    downloadPath: '/admin/nursery-certificate/download',
    className: 'NURSERY 3',
    viewFolder: 'nurseryCertificateTemplates',
    templateField: 'nurseryCertificateTemplate',
    defaultTemplate: 'template-2',
    pageTitle: 'Nursery Certificate',
    fileSuffix: 'nursery-certificates'
});

// BASIC 6    ->  views/basicCertificateTemplates/template-N.ejs
registerCertificateRoutes(router, {
    pagePath: '/admin/basic-certificate',
    downloadPath: '/admin/basic6-certificate/download',
    className: 'BASIC 6',
    viewFolder: 'basicCertificateTemplates',
    templateField: 'basicCertificateTemplate',
    defaultTemplate: 'template-4',
    pageTitle: 'Basic 6 Certificate',
    fileSuffix: 'basic6-certificates'
});


module.exports = router;