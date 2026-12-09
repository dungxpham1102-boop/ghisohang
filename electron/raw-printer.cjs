'use strict';

const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');

let workerProc = null;
let workerBuffer = '';
let pending = null;
let queue = Promise.resolve();
let helperPath = null;

const PS_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

public class RawPrinterHelper {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Ansi)]
  public class DOCINFOA {
    [MarshalAs(UnmanagedType.LPStr)] public string pDocName;
    [MarshalAs(UnmanagedType.LPStr)] public string pOutputFile;
    [MarshalAs(UnmanagedType.LPStr)] public string pDataType;
  }

  [DllImport("winspool.Drv", EntryPoint = "OpenPrinterA", SetLastError = true, CharSet = CharSet.Ansi, ExactSpelling = true, CallingConvention = CallingConvention.StdCall)]
  public static extern bool OpenPrinter([MarshalAs(UnmanagedType.LPStr)] string szPrinter, out IntPtr hPrinter, IntPtr pd);

  [DllImport("winspool.Drv", EntryPoint = "ClosePrinter", SetLastError = true, ExactSpelling = true, CallingConvention = CallingConvention.StdCall)]
  public static extern bool ClosePrinter(IntPtr hPrinter);

  [DllImport("winspool.Drv", EntryPoint = "StartDocPrinterA", SetLastError = true, CharSet = CharSet.Ansi, ExactSpelling = true, CallingConvention = CallingConvention.StdCall)]
  public static extern int StartDocPrinter(IntPtr hPrinter, Int32 level, [In, MarshalAs(UnmanagedType.LPStruct)] DOCINFOA di);

  [DllImport("winspool.Drv", EntryPoint = "EndDocPrinter", SetLastError = true, ExactSpelling = true, CallingConvention = CallingConvention.StdCall)]
  public static extern bool EndDocPrinter(IntPtr hPrinter);

  [DllImport("winspool.Drv", EntryPoint = "StartPagePrinter", SetLastError = true, ExactSpelling = true, CallingConvention = CallingConvention.StdCall)]
  public static extern bool StartPagePrinter(IntPtr hPrinter);

  [DllImport("winspool.Drv", EntryPoint = "EndPagePrinter", SetLastError = true, ExactSpelling = true, CallingConvention = CallingConvention.StdCall)]
  public static extern bool EndPagePrinter(IntPtr hPrinter);

  [DllImport("winspool.Drv", EntryPoint = "WritePrinter", SetLastError = true, ExactSpelling = true, CallingConvention = CallingConvention.StdCall)]
  public static extern bool WritePrinter(IntPtr hPrinter, IntPtr pBytes, Int32 dwCount, out Int32 dwWritten);

  public static string SendBytes(string szPrinterName, byte[] bytes) {
    IntPtr hPrinter = IntPtr.Zero;
    IntPtr pUnmanagedBytes = IntPtr.Zero;
    try {
      if (!OpenPrinter(szPrinterName, out hPrinter, IntPtr.Zero)) {
        return "OpenPrinter failed (Win32 error " + Marshal.GetLastWin32Error() + ")";
      }
      DOCINFOA di = new DOCINFOA();
      di.pDocName = "GhiSoHang ESC/POS";
      di.pDataType = "RAW";
      int jobId = StartDocPrinter(hPrinter, 1, di);
      if (jobId <= 0) {
        return "StartDocPrinter failed (Win32 error " + Marshal.GetLastWin32Error() + ")";
      }
      try {
        if (!StartPagePrinter(hPrinter)) {
          return "StartPagePrinter failed (Win32 error " + Marshal.GetLastWin32Error() + ")";
        }
        try {
          pUnmanagedBytes = Marshal.AllocCoTaskMem(bytes.Length);
          Marshal.Copy(bytes, 0, pUnmanagedBytes, bytes.Length);
          int dwWritten = 0;
          if (!WritePrinter(hPrinter, pUnmanagedBytes, bytes.Length, out dwWritten) || dwWritten != bytes.Length) {
            return "WritePrinter failed (Win32 error " + Marshal.GetLastWin32Error() + ")";
          }
          return "";
        } finally {
          EndPagePrinter(hPrinter);
        }
      } finally {
        EndDocPrinter(hPrinter);
      }
    } finally {
      if (pUnmanagedBytes != IntPtr.Zero) Marshal.FreeCoTaskMem(pUnmanagedBytes);
      if (hPrinter != IntPtr.Zero) ClosePrinter(hPrinter);
    }
  }
}
"@

while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  if ([string]::IsNullOrWhiteSpace($line)) { continue }
  try {
    $req = $line | ConvertFrom-Json
    $printerName = [string]$req.printerName
    $bytes = [Convert]::FromBase64String([string]$req.bytesBase64)
    $err = [RawPrinterHelper]::SendBytes($printerName, $bytes)
    if ([string]::IsNullOrEmpty($err)) {
      $out = @{ ok = $true } | ConvertTo-Json -Compress
    } else {
      $out = @{ ok = $false; error = $err } | ConvertTo-Json -Compress
    }
    [Console]::Out.WriteLine($out)
  } catch {
    $out = @{ ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress
    [Console]::Out.WriteLine($out)
  }
}
`;

function ensureHelperFile(userDataDir) {
  if (helperPath && fs.existsSync(helperPath)) return helperPath;
  const dir = userDataDir || process.cwd();
  fs.mkdirSync(dir, { recursive: true });
  helperPath = path.join(dir, 'raw-print-worker.ps1');
  fs.writeFileSync(helperPath, '\uFEFF' + PS_SCRIPT, 'utf8');
  return helperPath;
}

function killWorker() {
  if (workerProc && !workerProc.killed) {
    try {
      workerProc.kill();
    } catch (_) {}
  }
  workerProc = null;
  workerBuffer = '';
}

function getWorker(userDataDir) {
  if (workerProc && !workerProc.killed && workerProc.stdin.writable) {
    return workerProc;
  }
  const scriptFile = ensureHelperFile(userDataDir);
  workerBuffer = '';
  const proc = spawn(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptFile],
    {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    }
  );
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (chunk) => {
    workerBuffer += chunk;
    const nl = workerBuffer.indexOf('\n');
    if (nl !== -1) {
      const line = workerBuffer.slice(0, nl).trim();
      workerBuffer = workerBuffer.slice(nl + 1);
      if (pending) {
        const current = pending;
        pending = null;
        clearTimeout(current.timer);
        try {
          current.resolve(JSON.parse(line));
        } catch (err) {
          current.resolve({ ok: false, error: 'Phản hồi máy in không hợp lệ: ' + err.message });
        }
      }
    }
  });
  proc.stderr.setEncoding('utf8');
  proc.on('exit', () => {
    if (workerProc === proc) workerProc = null;
    if (pending) {
      const current = pending;
      pending = null;
      clearTimeout(current.timer);
      current.resolve({ ok: false, error: 'Tiến trình in RAW Windows đã dừng bất ngờ.' });
    }
  });
  proc.on('error', (err) => {
    if (workerProc === proc) workerProc = null;
    if (pending) {
      const current = pending;
      pending = null;
      clearTimeout(current.timer);
      current.resolve({ ok: false, error: err.message || 'Không khởi chạy được PowerShell in RAW.' });
    }
  });
  workerProc = proc;
  return proc;
}

function sendRawBytesToPrinter({ printerName, buffer, userDataDir }) {
  if (process.platform !== 'win32') {
    return Promise.resolve({
      ok: false,
      error: 'In USB RAW Spooler chỉ hỗ trợ trên Windows.',
    });
  }
  const cleanName = String(printerName || '').trim();
  if (!cleanName) {
    return Promise.resolve({ ok: false, error: 'Chưa chọn tên máy in USB trên Windows.' });
  }
  if (!buffer || buffer.length === 0) {
    return Promise.resolve({ ok: false, error: 'Không có dữ liệu in.' });
  }

  const run = () =>
    new Promise((resolve) => {
      try {
        const proc = getWorker(userDataDir);
        const timer = setTimeout(() => {
          if (pending && pending.resolve === resolve) {
            pending = null;
            killWorker();
            resolve({ ok: false, error: 'Hết thời gian chờ gửi lệnh tới máy in Windows.' });
          }
        }, 12000);

        pending = { resolve, timer };
        const payload = JSON.stringify({
          printerName: cleanName,
          bytesBase64: Buffer.from(buffer).toString('base64'),
        });
        proc.stdin.write(payload + '\n', 'utf8');
      } catch (err) {
        resolve({ ok: false, error: err && err.message ? err.message : 'Lỗi gửi lệnh in RAW.' });
      }
    });

  const task = queue.then(run, run);
  queue = task.then(
    () => {},
    () => {}
  );
  return task;
}

function shutdownRawPrinter() {
  killWorker();
}

module.exports = {
  sendRawBytesToPrinter,
  shutdownRawPrinter,
};
