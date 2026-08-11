const express = require("express");
const fs = require("fs/promises");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { execFile } = require("child_process");
const { promisify } = require("util");

const execFileAsync = promisify(execFile);

const app = express();

const PORT = Number(process.env.PORT || 3000);

// Maximum LaTeX source accepted.
// 1 MB is more than enough for a normal resume.
const MAX_LATEX_SIZE = 1 * 1024 * 1024;

// Maximum compilation time.
const COMPILE_TIMEOUT = 60 * 1000;

// Maximum stdout/stderr captured from pdflatex.
const MAX_BUFFER = 10 * 1024 * 1024;

// JSON request limit.
app.use(
  express.json({
    limit: "2mb"
  })
);


// ============================================================
// Utility: create temporary directory
// ============================================================

async function createTempDirectory() {
  const prefix = path.join(
    os.tmpdir(),
    "latex-resume-"
  );

  return await fs.mkdtemp(prefix);
}


// ============================================================
// Utility: cleanup directory
// ============================================================

async function cleanupDirectory(dir) {

  if (!dir) {
    return;
  }

  try {

    await fs.rm(dir, {
      recursive: true,
      force: true
    });

    console.log(
      `Temporary directory removed: ${dir}`
    );

  } catch (error) {

    console.error(
      "Failed to cleanup temporary directory:",
      error.message
    );

  }
}


// ============================================================
// Validate LaTeX
// ============================================================

function validateLatex(latex) {

  if (typeof latex !== "string") {

    return {
      valid: false,
      error: "latex_code must be a string"
    };

  }

  if (latex.length === 0) {

    return {
      valid: false,
      error: "latex_code is empty"
    };

  }

  if (latex.length > MAX_LATEX_SIZE) {

    return {
      valid: false,
      error:
        `latex_code is too large. Maximum allowed size is ${MAX_LATEX_SIZE} bytes`
    };

  }


  // Remove BOM if present.
  const cleaned = latex.replace(/^\uFEFF/, "");


  if (!cleaned.includes("\\documentclass")) {

    return {
      valid: false,
      error:
        "Invalid LaTeX: \\documentclass not found"
    };

  }


  if (!cleaned.includes("\\begin{document}")) {

    return {
      valid: false,
      error:
        "Invalid LaTeX: \\begin{document} not found"
    };

  }


  if (!cleaned.includes("\\end{document}")) {

    return {
      valid: false,
      error:
        "Invalid LaTeX: \\end{document} not found"
    };

  }


  return {
    valid: true,
    latex: cleaned
  };
}


// ============================================================
// Extract useful LaTeX error information
// ============================================================

function extractLatexErrors(log) {

  if (!log) {
    return [];
  }

  const lines = log.split(/\r?\n/);

  const errors = [];

  for (let i = 0; i < lines.length; i++) {

    const line = lines[i];

    if (
      line.startsWith("!") ||
      line.includes("LaTeX Error:")
    ) {

      errors.push(
        lines
          .slice(
            Math.max(0, i - 1),
            Math.min(lines.length, i + 5)
          )
          .join("\n")
      );

    }

  }

  return errors.slice(0, 10);
}


// ============================================================
// Compile LaTeX
// ============================================================

async function compileLatex(
  texFile,
  outputDirectory
) {

  const args = [
    "-interaction=nonstopmode",
    "-halt-on-error",
    "-file-line-error",
    "-output-directory",
    outputDirectory,
    texFile
  ];


  try {

    const result = await execFileAsync(
      "pdflatex",
      args,
      {
        timeout: COMPILE_TIMEOUT,
        maxBuffer: MAX_BUFFER
      }
    );

    return {
      success: true,
      stdout: result.stdout || "",
      stderr: result.stderr || ""
    };

  } catch (error) {

    if (error.killed) {

      return {
        success: false,
        type: "timeout",
        error:
          "LaTeX compilation timed out"
      };

    }


    if (error.code === "ENOENT") {

      return {
        success: false,
        type: "pdflatex_missing",
        error:
          "pdflatex is not installed or not available in PATH"
      };

    }


    return {
      success: false,
      type: "latex_error",
      error:
        "LaTeX compilation failed",
      stdout:
        error.stdout || "",
      stderr:
        error.stderr || "",
      exitCode:
        error.code
    };

  }

}


// ============================================================
// POST /compile
// ============================================================

app.post("/compile", async (req, res) => {

  let tempDir = null;

  const requestId = crypto.randomUUID();

  console.log(
    `\n[${requestId}] New compilation request`
  );


  try {

    // --------------------------------------------------------
    // Validate request body
    // --------------------------------------------------------

    if (!req.body) {

      return res.status(400).json({

        success: false,

        error:
          "Request body is required",

        requestId

      });

    }


    const latexCode = req.body.latex_code;


    // --------------------------------------------------------
    // Validate LaTeX
    // --------------------------------------------------------

    const validation =
      validateLatex(latexCode);


    if (!validation.valid) {

      return res.status(400).json({

        success: false,

        error:
          validation.error,

        requestId

      });

    }


    const latex = validation.latex;


    console.log(
      `[${requestId}] LaTeX length: ${latex.length}`
    );


    console.log(
      `[${requestId}] Newlines: ${(latex.match(/\n/g) || []).length}`
    );


    // --------------------------------------------------------
    // IMPORTANT:
    //
    // DO NOT modify LaTeX here.
    //
    // No:
    //   replace(/\\n/g, "\n")
    //
    // No:
    //   normalizeLatex()
    //
    // No:
    //   JSON stringify/parse tricks.
    //
    // The string received from n8n is already decoded by
    // express.json().
    // --------------------------------------------------------


    // --------------------------------------------------------
    // Create isolated temporary directory
    // --------------------------------------------------------

    tempDir =
      await createTempDirectory();


    console.log(
      `[${requestId}] Temp directory: ${tempDir}`
    );


    const texFile =
      path.join(
        tempDir,
        "resume.tex"
      );


    const pdfFile =
      path.join(
        tempDir,
        "resume.pdf"
      );


    // --------------------------------------------------------
    // Write EXACT LaTeX
    // --------------------------------------------------------

    await fs.writeFile(
      texFile,
      latex,
      {
        encoding: "utf8",
        mode: 0o600
      }
    );


    // --------------------------------------------------------
    // Verify file
    // --------------------------------------------------------

    const savedLatex =
      await fs.readFile(
        texFile,
        "utf8"
      );


    if (savedLatex !== latex) {

      throw new Error(
        "LaTeX changed while writing the file"
      );

    }


    console.log(
      `[${requestId}] LaTeX written successfully`
    );


    // --------------------------------------------------------
    // Compile
    // --------------------------------------------------------

    console.log(
      `[${requestId}] Running pdflatex...`
    );


    const compilation =
      await compileLatex(
        texFile,
        tempDir
      );


    // --------------------------------------------------------
    // Compilation failure
    // --------------------------------------------------------

    if (!compilation.success) {

      const logFile =
        path.join(
          tempDir,
          "resume.log"
        );


      let log = "";

      try {

        log =
          await fs.readFile(
            logFile,
            "utf8"
          );

      } catch {

        log =
          "LaTeX log file was not created.";

      }


      const errors =
        extractLatexErrors(log);


      console.error(
        `[${requestId}] Compilation failed`
      );


      console.error(
        errors.join("\n\n")
      );


      return res.status(422).json({

        success: false,

        error:
          compilation.error,

        type:
          compilation.type,

        requestId,

        latexErrors:
          errors,

        stdout:
          compilation.stdout || "",

        stderr:
          compilation.stderr || "",

        log

      });

    }


    // --------------------------------------------------------
    // Check PDF exists
    // --------------------------------------------------------

    let pdfStats;

    try {

      pdfStats =
        await fs.stat(
          pdfFile
        );

    } catch {

      return res.status(500).json({

        success: false,

        error:
          "pdflatex completed but PDF was not created",

        requestId

      });

    }


    // --------------------------------------------------------
    // Check PDF is not empty
    // --------------------------------------------------------

    if (pdfStats.size === 0) {

      return res.status(500).json({

        success: false,

        error:
          "Generated PDF is empty",

        requestId

      });

    }


    // --------------------------------------------------------
    // Read PDF
    // --------------------------------------------------------

    const pdf =
      await fs.readFile(
        pdfFile
      );


    // --------------------------------------------------------
    // Basic PDF signature validation
    // --------------------------------------------------------

    const pdfHeader =
      pdf
        .subarray(0, 5)
        .toString();


    if (pdfHeader !== "%PDF-") {

      return res.status(500).json({

        success: false,

        error:
          "Generated file is not a valid PDF",

        requestId

      });

    }


    console.log(
      `[${requestId}] PDF created: ${pdf.length} bytes`
    );


    // --------------------------------------------------------
    // Send PDF
    // --------------------------------------------------------

    res.status(200);

    res.setHeader(
      "Content-Type",
      "application/pdf"
    );

    res.setHeader(
      "Content-Disposition",
      'attachment; filename="resume.pdf"'
    );

    res.setHeader(
      "Content-Length",
      pdf.length
    );

    res.setHeader(
      "X-Request-ID",
      requestId
    );


    return res.end(pdf);


  } catch (error) {

    console.error(
      `[${requestId}] Server error:`,
      error
    );


    if (!res.headersSent) {

      return res.status(500).json({

        success: false,

        error:
          "Internal server error",

        message:
          error.message,

        requestId

      });

    }

  } finally {

    // --------------------------------------------------------
    // ALWAYS clean temporary files
    // --------------------------------------------------------

    await cleanupDirectory(
      tempDir
    );

  }

});


// ============================================================
// Health endpoint
// ============================================================

app.get("/", async (req, res) => {

  res.json({

    success: true,

    service:
      "LaTeX PDF Compiler",

    status:
      "running",

    engine:
      "pdflatex"

  });

});


// ============================================================
// 404
// ============================================================

app.use((req, res) => {

  res.status(404).json({

    success: false,

    error:
      "Route not found"

  });

});


// ============================================================
// JSON error handler
// ============================================================

app.use((error, req, res, next) => {

  console.error(
    "Express error:",
    error
  );


  if (
    error.type ===
    "entity.too.large"
  ) {

    return res.status(413).json({

      success: false,

      error:
        "Request body is too large"

    });

  }


  if (
    error instanceof SyntaxError &&
    error.status === 400 &&
    error.type === "entity.parse.failed"
  ) {

    return res.status(400).json({

      success: false,

      error:
        "Invalid JSON request body"

    });

  }


  return res.status(500).json({

    success: false,

    error:
      "Request processing failed",

    message:
      error.message

  });

});


// ============================================================
// Graceful shutdown
// ============================================================

let server;

server =
  app.listen(PORT, "0.0.0.0", () => {
    console.log(`LaTeX server running on port ${PORT}`);
});

async function shutdown(signal) {

  console.log(
    `\nReceived ${signal}. Shutting down...`
  );


  server.close(() => {

    console.log(
      "HTTP server closed."
    );

    process.exit(0);

  });

}


process.on(
  "SIGTERM",
  () => shutdown("SIGTERM")
);

process.on(
  "SIGINT",
  () => shutdown("SIGINT")
);