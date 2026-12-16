param(
    [Parameter(Mandatory = $true)]
    [string] $PrinterName
)

$ErrorActionPreference = 'Stop'

$source = @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;

public static class WindowsRawPrinterNative
{
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct DOC_INFO_1
    {
        [MarshalAs(UnmanagedType.LPWStr)] public string pDocName;
        [MarshalAs(UnmanagedType.LPWStr)] public string pOutputFile;
        [MarshalAs(UnmanagedType.LPWStr)] public string pDatatype;
    }

    [DllImport("winspool.drv", EntryPoint = "OpenPrinterW", ExactSpelling = true, SetLastError = true, CharSet = CharSet.Unicode)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool OpenPrinterW(string printerName, out IntPtr printer, IntPtr defaults);

    [DllImport("winspool.drv", EntryPoint = "StartDocPrinterW", ExactSpelling = true, SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern int StartDocPrinterW(IntPtr printer, int level, ref DOC_INFO_1 documentInfo);

    [DllImport("winspool.drv", EntryPoint = "StartPagePrinter", ExactSpelling = true, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool StartPagePrinter(IntPtr printer);

    [DllImport("winspool.drv", EntryPoint = "WritePrinter", ExactSpelling = true, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool WritePrinter(IntPtr printer, byte[] data, int count, out int written);

    [DllImport("winspool.drv", EntryPoint = "EndPagePrinter", ExactSpelling = true, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool EndPagePrinter(IntPtr printer);

    [DllImport("winspool.drv", EntryPoint = "EndDocPrinter", ExactSpelling = true, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool EndDocPrinter(IntPtr printer);

    [DllImport("winspool.drv", EntryPoint = "ClosePrinter", ExactSpelling = true, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool ClosePrinter(IntPtr printer);

    private static Win32Exception LastError(string operation)
    {
        return new Win32Exception(Marshal.GetLastWin32Error(), operation + " failed");
    }

    public static int PrintRaw(string printerName, byte[] data)
    {
        IntPtr printer;
        if (!OpenPrinterW(printerName, out printer, IntPtr.Zero))
            throw LastError("OpenPrinter");

        bool documentStarted = false;
        bool pageStarted = false;
        int jobId = 0;
        try
        {
            DOC_INFO_1 documentInfo = new DOC_INFO_1();
            documentInfo.pDocName = "Vertexia Retail POS RAW";
            documentInfo.pOutputFile = null;
            documentInfo.pDatatype = "RAW";
            jobId = StartDocPrinterW(printer, 1, ref documentInfo);
            if (jobId == 0)
                throw LastError("StartDocPrinter");
            documentStarted = true;

            if (!StartPagePrinter(printer))
                throw LastError("StartPagePrinter");
            pageStarted = true;

            int written;
            if (!WritePrinter(printer, data, data.Length, out written))
                throw LastError("WritePrinter");
            if (written != data.Length)
                throw new InvalidOperationException("WritePrinter wrote fewer bytes than requested");

            if (!EndPagePrinter(printer))
                throw LastError("EndPagePrinter");
            pageStarted = false;

            if (!EndDocPrinter(printer))
                throw LastError("EndDocPrinter");
            documentStarted = false;
        }
        finally
        {
            if (pageStarted)
                EndPagePrinter(printer);
            if (documentStarted)
                EndDocPrinter(printer);
            ClosePrinter(printer);
        }

        return jobId;
    }
}
'@

try {
    Add-Type -TypeDefinition $source -Language CSharp

    $encodedData = [Console]::In.ReadToEnd().Trim()
    if ([string]::IsNullOrWhiteSpace($encodedData)) {
        throw 'No RAW print data was provided'
    }

    $data = [Convert]::FromBase64String($encodedData)
    $jobId = [WindowsRawPrinterNative]::PrintRaw($PrinterName, $data)
    Write-Output "RAW print job $jobId submitted to $PrinterName"
} catch {
    [Console]::Error.WriteLine($_.Exception.ToString())
    exit 1
}
