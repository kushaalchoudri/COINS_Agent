const approuter = require('@sap/approuter');
const ar = approuter();

// Force no-cache on HTML/JS/CSS so users always get latest files
ar.beforeRequestHandler.use((req, res, next) => {
    const url = req.url || '';
    if (/\.(html|js|css)(\?.*)?$/.test(url) || url === '/' || url === '') {
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0');
    }
    next();
});

ar.start();
