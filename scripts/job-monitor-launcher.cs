using System;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Windows.Forms;

[assembly: AssemblyTitle("OpenShelf Studio")]
[assembly: AssemblyDescription("Launch the OpenShelf workflow monitor")]
[assembly: AssemblyVersion("1.0.0.0")]

internal static class JobMonitorLauncher
{
    [STAThread]
    private static int Main()
    {
        string root = AppDomain.CurrentDomain.BaseDirectory;
        string script = Path.Combine(root, "pipeline", "scripts", "job-monitor.pyw");
        string python = Path.Combine(root, ".venv", "Scripts", "pythonw.exe");

        if (!File.Exists(script))
        {
            return ShowError("Keep OpenShelf Studio.exe in the OpenShelf project folder. " +
                "The monitor entry point pipeline/scripts/job-monitor.pyw is missing. " +
                "Create a shortcut to the executable if you want to open it from elsewhere.");
        }
        if (!File.Exists(python))
        {
            return ShowError("OpenShelf's root Python .venv is missing. " +
                "Run the pipeline setup in README.md, then open Studio again.");
        }

        try
        {
            var start = new ProcessStartInfo
            {
                FileName = python,
                Arguments = "\"" + script + "\"",
                WorkingDirectory = root,
                UseShellExecute = false,
                CreateNoWindow = true,
                WindowStyle = ProcessWindowStyle.Hidden
            };
            using (Process process = Process.Start(start))
            {
                if (process == null)
                    return ShowError("Windows could not launch OpenShelf Studio.");
            }
            return 0;
        }
        catch (Exception)
        {
            return ShowError("Windows could not launch OpenShelf Studio. " +
                "Check the root Python .venv and the pipeline setup in README.md.");
        }
    }

    private static int ShowError(string message)
    {
        MessageBox.Show(message, "OpenShelf Studio", MessageBoxButtons.OK, MessageBoxIcon.Error);
        return 1;
    }
}
