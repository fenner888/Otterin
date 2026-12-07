using System.Diagnostics;
using System.Drawing;
using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;
using Microsoft.Win32;
using QRCoder;
using Windows.Services.Store;

namespace DevinX.Connector.Windows;

internal static class Program
{
    [STAThread]
    private static int Main(string[] args)
    {
        if (args.Length == 1 && args[0] == "--verify-qr-renderer")
        {
            return QrCodeRenderer.Verify() ? 0 : 1;
        }

        if (args.Length == 1 && args[0] == "--verify-runtime-launch")
        {
            return RuntimeBundle.VerifyLaunch() ? 0 : 1;
        }

        ApplicationConfiguration.Initialize();
        Application.Run(new ConnectorForm());
        return 0;
    }
}

internal sealed record StagedRuntime(string NodePath, string ScriptPath, string WorkingDirectory);

internal static class RuntimeBundle
{
    private static readonly string[] RequiredFiles =
    [
        "connector-runtime.cjs",
        "runtime/node.exe",
        "windows-dpapi-helper.exe",
    ];

    internal static StagedRuntime Stage()
    {
        var sourceRoot = Path.Combine(AppContext.BaseDirectory, "Resources");
        var localRootOverride = Environment.GetEnvironmentVariable("DEVINX_RUNTIME_STAGE_ROOT");
        var connectorRoot = string.IsNullOrWhiteSpace(localRootOverride)
            ? Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "DevinX",
                "Connector")
            : Path.GetFullPath(localRootOverride);
        var runtimeRoot = Path.Combine(connectorRoot, "Runtime");
        var workingDirectory = Path.Combine(connectorRoot, "Data");

        ValidateSource(sourceRoot);
        Directory.CreateDirectory(runtimeRoot);
        Directory.CreateDirectory(workingDirectory);

        var expectedHashes = RequiredFiles.ToDictionary(
            relativePath => relativePath,
            relativePath => HashFile(Path.Combine(sourceRoot, relativePath)),
            StringComparer.OrdinalIgnoreCase);
        var fingerprint = Fingerprint(expectedHashes);
        var stagedRoot = Path.Combine(runtimeRoot, fingerprint);

        using (AcquireLock(runtimeRoot))
        {
            if (!VerifyStaged(stagedRoot, expectedHashes))
            {
                TryDeleteDirectory(stagedRoot);
                var temporaryRoot = Path.Combine(runtimeRoot, $".staging-{Guid.NewGuid():N}");
                try
                {
                    foreach (var relativePath in RequiredFiles)
                    {
                        var source = Path.Combine(sourceRoot, relativePath);
                        var destination = Path.Combine(temporaryRoot, relativePath);
                        Directory.CreateDirectory(Path.GetDirectoryName(destination)!);
                        File.Copy(source, destination, overwrite: false);
                    }
                    if (!VerifyStaged(temporaryRoot, expectedHashes))
                    {
                        throw new InvalidDataException("The staged Connector runtime failed integrity verification.");
                    }
                    Directory.Move(temporaryRoot, stagedRoot);
                }
                finally
                {
                    TryDeleteDirectory(temporaryRoot);
                }
            }

            CleanupOldVersions(runtimeRoot, fingerprint);
        }

        return new StagedRuntime(
            Path.Combine(stagedRoot, "runtime", "node.exe"),
            Path.Combine(stagedRoot, "connector-runtime.cjs"),
            workingDirectory);
    }

    internal static bool VerifyLaunch()
    {
        try
        {
            var staged = Stage();
            if (!RunProbe(staged.NodePath, ["--version"], staged.WorkingDirectory, 0)) return false;
            var helper = Path.Combine(Path.GetDirectoryName(staged.ScriptPath)!, "windows-dpapi-helper.exe");
            return RunProbe(helper, ["probe"], staged.WorkingDirectory, 0);
        }
        catch
        {
            return false;
        }
    }

    private static bool RunProbe(
        string executable,
        IReadOnlyList<string> arguments,
        string workingDirectory,
        int acceptedExitCode)
    {
        using var process = new Process
        {
            StartInfo = new ProcessStartInfo
            {
                FileName = executable,
                WorkingDirectory = workingDirectory,
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
            },
        };
        foreach (var argument in arguments) process.StartInfo.ArgumentList.Add(argument);
        if (!process.Start()) return false;
        var outputTask = process.StandardOutput.ReadToEndAsync();
        var errorTask = process.StandardError.ReadToEndAsync();
        if (!process.WaitForExit(15_000))
        {
            process.Kill(entireProcessTree: true);
            return false;
        }
        Task.WaitAll([outputTask, errorTask], 5_000);
        return process.ExitCode == acceptedExitCode;
    }

    private static void ValidateSource(string sourceRoot)
    {
        if (!Directory.Exists(sourceRoot)) throw new DirectoryNotFoundException();
        if (HasReparsePoint(sourceRoot)) throw new InvalidDataException();
        foreach (var relativePath in RequiredFiles)
        {
            var source = Path.Combine(sourceRoot, relativePath);
            if (!File.Exists(source) || HasReparsePoint(source)) throw new FileNotFoundException();
        }
    }

    private static bool VerifyStaged(string stagedRoot, IReadOnlyDictionary<string, string> hashes)
    {
        if (!Directory.Exists(stagedRoot) || HasReparsePoint(stagedRoot)) return false;
        var actualFiles = Directory
            .EnumerateFiles(stagedRoot, "*", SearchOption.AllDirectories)
            .Select(path => Path.GetRelativePath(stagedRoot, path).Replace('\\', '/'))
            .Order(StringComparer.OrdinalIgnoreCase)
            .ToArray();
        if (!actualFiles.SequenceEqual(RequiredFiles.Order(StringComparer.OrdinalIgnoreCase), StringComparer.OrdinalIgnoreCase))
        {
            return false;
        }
        foreach (var relativePath in RequiredFiles)
        {
            var path = Path.Combine(stagedRoot, relativePath);
            if (HasReparsePoint(path) || HashFile(path) != hashes[relativePath]) return false;
        }
        return true;
    }

    private static string Fingerprint(IReadOnlyDictionary<string, string> hashes)
    {
        var value = string.Join(
            "\n",
            hashes.OrderBy(item => item.Key, StringComparer.Ordinal).Select(item => $"{item.Key}:{item.Value}"));
        return Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(value)));
    }

    private static string HashFile(string path)
    {
        using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read);
        return Convert.ToHexStringLower(SHA256.HashData(stream));
    }

    private static FileStream AcquireLock(string runtimeRoot)
    {
        var path = Path.Combine(runtimeRoot, ".stage.lock");
        for (var attempt = 0; attempt < 40; attempt++)
        {
            try
            {
                return new FileStream(path, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None);
            }
            catch (IOException) when (attempt < 39)
            {
                Thread.Sleep(50);
            }
        }
        throw new IOException("The Connector runtime staging lock is unavailable.");
    }

    private static void CleanupOldVersions(string runtimeRoot, string currentFingerprint)
    {
        foreach (var directory in Directory.EnumerateDirectories(runtimeRoot))
        {
            var name = Path.GetFileName(directory);
            if (name.Equals(currentFingerprint, StringComparison.OrdinalIgnoreCase)) continue;
            if (name.StartsWith(".staging-", StringComparison.Ordinal)
                || name.Length == 64 && name.All(Uri.IsHexDigit))
            {
                TryDeleteDirectory(directory);
            }
        }
    }

    private static bool HasReparsePoint(string path) =>
        (File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0;

    private static void TryDeleteDirectory(string path)
    {
        try
        {
            if (Directory.Exists(path)) Directory.Delete(path, recursive: true);
        }
        catch (IOException)
        {
        }
        catch (UnauthorizedAccessException)
        {
        }
    }
}

internal static class QrCodeRenderer
{
    private const int PixelsPerModule = 8;

    internal static Bitmap Render(string payload)
    {
        if (string.IsNullOrWhiteSpace(payload))
        {
            throw new ArgumentException("A pairing payload is required.", nameof(payload));
        }

        using var generator = new QRCodeGenerator();
        using var data = generator.CreateQrCode(payload, QRCodeGenerator.ECCLevel.M);
        using var qrCode = new QRCode(data);
        using var rendered = qrCode.GetGraphic(
            PixelsPerModule,
            Color.Black,
            Color.White,
            drawQuietZones: true);
        return new Bitmap(rendered);
    }

    internal static bool Verify()
    {
        using var bitmap = Render(
            "{\"version\":1,\"type\":\"pairing_offer\",\"url\":\"https://100.64.0.1:43110\",\"pairingId\":\"windows-qr-self-test\"}");
        if (bitmap.Width <= 0 || bitmap.Height <= 0) return false;

        var hasDarkPixel = false;
        var hasLightPixel = false;
        for (var y = 0; y < bitmap.Height && !(hasDarkPixel && hasLightPixel); y++)
        {
            for (var x = 0; x < bitmap.Width && !(hasDarkPixel && hasLightPixel); x++)
            {
                var pixel = bitmap.GetPixel(x, y);
                hasDarkPixel |= pixel.R < 32 && pixel.G < 32 && pixel.B < 32;
                hasLightPixel |= pixel.R > 223 && pixel.G > 223 && pixel.B > 223;
            }
        }

        return hasDarkPixel && hasLightPixel;
    }
}

internal sealed class ConnectorForm : Form
{
    private const string SameBotRequests = "Two requests come from the same Bot; allow them one at a time";
    private const int MaximumIpcLineCharacters = 16_384;
    private const string StartupTaskId = "DevinXConnectorStartup";
    private const string StartupValueName = "DevinX Connector";
    private const string ReleasePage = "https://apps.microsoft.com/detail/9N52Z3FVMFH8";
    private const string StorePackageFamily = "DevinXTools.DevinXConnector_vdtqrt4vd5wrc";
    private const string SetupGuide =
        "https://github.com/fenner888/Otterin/blob/main/docs/devinx-connector.md";
    private readonly Label statusLabel = new() { AutoSize = true, Font = new Font("Segoe UI", 18, FontStyle.Bold) };
    private readonly Label detailLabel = new() { AutoSize = true, ForeColor = Color.DimGray, Margin = new Padding(0, 8, 0, 4) };
    private readonly PictureBox qrImage = new()
    {
        Width = 280,
        Height = 280,
        BackColor = Color.White,
        SizeMode = PictureBoxSizeMode.Zoom,
        AccessibleName = "iPhone pairing code",
        TabStop = false,
    };
    private readonly Button regenerateButton = new() { Text = "Generate new code", AutoSize = true };
    private readonly CheckBox launchAtLogin = new() { Text = "Open Otterin Connector when I sign in", AutoSize = true };
    private readonly Label devicesTitle = new()
    {
        Text = "Paired iPhones",
        AutoSize = true,
        Font = new Font("Segoe UI", 14, FontStyle.Bold),
        Margin = new Padding(0, 18, 0, 8),
        Visible = false,
    };
    private readonly FlowLayoutPanel devicesList = new()
    {
        AutoSize = true,
        FlowDirection = FlowDirection.TopDown,
        WrapContents = false,
        Visible = false,
    };
    private readonly Label mailboxNotice = new() { AutoSize = true, AccessibleRole = AccessibleRole.Alert };
    private readonly FlowLayoutPanel mailboxPanel = new()
    {
        AutoSize = true,
        FlowDirection = FlowDirection.TopDown,
        WrapContents = false,
    };
    private string? accessWorkspaceId;
    private bool accessStatus = true;
    private bool accessStart;
    private decimal accessDays = 1;
    private bool manualGrantExpanded;
    private readonly Button releasesButton = new() { Text = "Open Microsoft Store", AutoSize = true };
    private readonly Button checkUpdatesButton = new() { Text = "Check for updates", AutoSize = true };
    private readonly Button installUpdateButton = new() { Text = "Install update", AutoSize = true, Visible = false };
    private readonly Label updateStatusLabel = new()
    {
        AutoSize = true,
        MaximumSize = new Size(520, 0),
        ForeColor = Color.DimGray,
    };
    private readonly Button helpButton = new() { Text = "Setup and uninstall help", AutoSize = true };
    private readonly NotifyIcon trayIcon = new() { Text = "Otterin Connector", Visible = true };
    private readonly SemaphoreSlim writeLock = new(1, 1);
    private Process? runtime;
    private bool exiting;
    private bool launchAtLoginInitializing = true;
    private bool buildingDeviceCards;
    private bool showingPairedNotice;
    private StoreContext? storeContext;
    private IReadOnlyList<StorePackageUpdate> availableUpdates = [];
    private readonly ConnectorPage localPage = new();
    private readonly ConnectorPage botPage = new();
    private readonly ConnectorPage settingsPage = new();
    private readonly List<Button> navigationButtons = [];
    private readonly List<Image> brandImages = [];

    public ConnectorForm()
    {
        AutoScaleMode = AutoScaleMode.Dpi;
        Text = "Otterin Connector";
        Width = 700;
        Height = 900;
        MinimumSize = new Size(620, 700);
        StartPosition = FormStartPosition.CenterScreen;
        Font = new Font("Segoe UI", 11);
        BackColor = ConnectorTheme.Canvas;
        ForeColor = ConnectorTheme.Text;
        Icon = ConnectorTheme.LoadIcon();

        var shell = new TableLayoutPanel
        {
            Dock = DockStyle.Fill, ColumnCount = 1, RowCount = 3, Margin = Padding.Empty,
        };
        shell.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
        shell.RowStyles.Add(new RowStyle(SizeType.AutoSize));
        shell.RowStyles.Add(new RowStyle(SizeType.AutoSize));
        shell.RowStyles.Add(new RowStyle(SizeType.Percent, 100));
        shell.Controls.Add(CreateBrandHeader(), 0, 0);
        var navigation = new FlowLayoutPanel
        {
            Dock = DockStyle.Fill, AutoSize = true, WrapContents = false,
            Padding = new Padding(24, 0, 24, 8), Margin = Padding.Empty,
        };
        var pageHost = new Panel { Dock = DockStyle.Fill, Margin = Padding.Empty };
        var pages = new[] { localPage, botPage, settingsPage };
        var names = new[] { "This PC", "Bot access", "Settings" };
        for (var index = 0; index < pages.Length; index++)
        {
            var pageIndex = index;
            var button = new Button { Text = names[index], AutoSize = true, AccessibleName = names[index] };
            button.Click += (_, _) => SelectPage(pageIndex);
            navigationButtons.Add(button);
            navigation.Controls.Add(button);
            pages[index].Visible = index == 0;
            pageHost.Controls.Add(pages[index]);
        }
        shell.Controls.Add(navigation, 0, 1);
        shell.Controls.Add(pageHost, 0, 2);

        var connection = new ConnectorCard();
        connection.Controls.Add(ConnectorTheme.Caption("LOCAL CONNECTION"));
        connection.Controls.Add(statusLabel);
        connection.Controls.Add(detailLabel);
        localPage.Controls.Add(connection);

        var pairing = new ConnectorCard();
        pairing.Controls.Add(ConnectorTheme.Heading("Pair your iPhone"));
        pairing.Controls.Add(ConnectorTheme.Caption("Scan this code with Otterin on your iPhone. Approve the connection here, then choose what it may do."));
        pairing.Controls.Add(qrImage);
        pairing.Controls.Add(regenerateButton);
        localPage.Controls.Add(pairing);
        localPage.Controls.Add(devicesTitle);
        localPage.Controls.Add(devicesList);
        localPage.Controls.Add(ConnectorTheme.Caption("Private through Tailscale. Every iPhone request is verified. Your Devin credentials stay on this PC."));

        var mailbox = new ConnectorCard();
        mailbox.Controls.Add(ConnectorTheme.Heading("Bot access"));
        mailbox.Controls.Add(ConnectorTheme.Caption("Let trusted Bots reach this PC. You choose the workspace, actions and expiry. Access stays off until you enable it."));
        var refreshMailbox = new Button { Text = "Refresh mailbox and workspaces", AutoSize = true };
        refreshMailbox.Click += async (_, _) =>
            await SendCommandAsync(new { version = 1, type = "mailbox_list", accessRequestDetails = true });
        mailbox.Controls.Add(refreshMailbox);
        mailbox.Controls.Add(mailboxNotice);
        mailbox.Controls.Add(mailboxPanel);
        botPage.Controls.Add(mailbox);

        var startup = new ConnectorCard();
        startup.Controls.Add(ConnectorTheme.Heading("Make yourself at home"));
        startup.Controls.Add(launchAtLogin);
        startup.Controls.Add(ConnectorTheme.Caption("Closing the window keeps Connector in the notification area. Choose Quit there to disconnect."));
        settingsPage.Controls.Add(startup);
        var supportActions = new FlowLayoutPanel
        {
            AutoSize = true,
            FlowDirection = FlowDirection.LeftToRight,
            WrapContents = true,
            Margin = Padding.Empty,
            MaximumSize = new Size(500, 0),
        };
        supportActions.Controls.Add(releasesButton);
        supportActions.Controls.Add(checkUpdatesButton);
        supportActions.Controls.Add(installUpdateButton);
        supportActions.Controls.Add(helpButton);
        var usesStoreUpdates = IsStorePackage();
        checkUpdatesButton.Visible = usesStoreUpdates;
        releasesButton.Visible = !usesStoreUpdates;

        var support = new ConnectorCard();
        support.Controls.Add(ConnectorTheme.Heading("Updates & help"));
        support.Controls.Add(supportActions);
        support.Controls.Add(updateStatusLabel);
        settingsPage.Controls.Add(support);
        Controls.Add(shell);
        ConnectorTheme.Apply(this);
        ConnectorTheme.StyleButton(regenerateButton, primary: true);
        SelectPage(0);

        regenerateButton.Click += async (_, _) =>
        {
            showingPairedNotice = false;
            qrImage.Visible = true;
            regenerateButton.Text = "Generate new code";
            await SendCommandAsync(new { version = 1, type = "regenerate" });
        };
        releasesButton.Click += (_, _) => OpenOfficialPage(ReleasePage);
        checkUpdatesButton.Click += async (_, _) => await CheckForUpdatesAsync();
        installUpdateButton.Click += async (_, _) => await InstallUpdateAsync();
        helpButton.Click += (_, _) => OpenOfficialPage(SetupGuide);
        launchAtLogin.CheckedChanged += async (_, _) => await HandleLaunchAtLoginChangedAsync();
        FormClosing += HandleFormClosing;
        Shown += async (_, _) =>
        {
            await InitializeLaunchAtLoginAsync();
            await StartRuntimeAsync();
        };

        var menu = new ContextMenuStrip();
        menu.Items.Add("Open Otterin Connector", null, (_, _) => RestoreWindow());
        menu.Items.Add("Quit Otterin Connector", null, async (_, _) => await ExitAsync());
        trayIcon.ContextMenuStrip = menu;
        trayIcon.Icon = Icon;
        trayIcon.DoubleClick += (_, _) => RestoreWindow();
        SetStatus("Starting…", "Checking Tailscale and Devin for Terminal");
    }

    private Control CreateBrandHeader()
    {
        var header = new TableLayoutPanel
        {
            Dock = DockStyle.Fill, AutoSize = true, ColumnCount = 2, RowCount = 1,
            Padding = new Padding(24, 20, 24, 16), Margin = Padding.Empty,
        };
        header.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 104));
        header.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
        var otter = ConnectorTheme.LoadImage("icon-welcome.png");
        var wordmark = ConnectorTheme.LoadWordmark(ConnectorTheme.Canvas.GetBrightness() > 0.5f
            ? "wordmark-onlight.png" : "wordmark-transparent.png");
        brandImages.AddRange([otter, wordmark]);
        header.Controls.Add(new PictureBox
        {
            Image = otter, Size = new Size(88, 88), SizeMode = PictureBoxSizeMode.Zoom,
            TabStop = false, AccessibleName = "Otterin otter", Margin = Padding.Empty,
        }, 0, 0);
        var copy = new FlowLayoutPanel
        {
            AutoSize = true, FlowDirection = FlowDirection.TopDown, WrapContents = false,
            Dock = DockStyle.Fill, Margin = Padding.Empty,
        };
        copy.Controls.Add(new PictureBox
        {
            Image = wordmark, Size = new Size(100, 36), SizeMode = PictureBoxSizeMode.Zoom,
            TabStop = false, AccessibleName = "Otterin", Margin = new Padding(6, 0, 0, 4),
        });
        copy.Controls.Add(new Label
        {
            Text = "Connector", AutoSize = true, Font = new Font("Segoe UI", 14, FontStyle.Bold),
            Margin = Padding.Empty,
        });
        copy.Controls.Add(ConnectorTheme.Caption("Your PC. Your sessions. Within reach."));
        header.Controls.Add(copy, 1, 0);
        return header;
    }

    private void SelectPage(int index)
    {
        var pages = new[] { localPage, botPage, settingsPage };
        for (var current = 0; current < pages.Length; current++)
        {
            pages[current].Visible = current == index;
            ConnectorTheme.StyleButton(navigationButtons[current], primary: current == index);
            navigationButtons[current].AccessibleDescription = current == index ? "Current page" : "Open page";
        }
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            trayIcon.Dispose();
            qrImage.Image?.Dispose();
            foreach (var image in brandImages) image.Dispose();
            Icon?.Dispose();
        }
        base.Dispose(disposing);
    }

    private async Task StartRuntimeAsync()
    {
        try
        {
            var staged = RuntimeBundle.Stage();
            runtime = new Process
            {
                StartInfo = new ProcessStartInfo
                {
                    FileName = staged.NodePath,
                    ArgumentList = { staged.ScriptPath },
                    WorkingDirectory = staged.WorkingDirectory,
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    RedirectStandardInput = true,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                    StandardInputEncoding = new UTF8Encoding(false),
                    StandardOutputEncoding = new UTF8Encoding(false),
                },
                EnableRaisingEvents = true,
            };
            runtime.Exited += (_, _) => BeginInvoke(() => SetStatus("Needs attention", "The Connector runtime stopped. Quit and reopen Otterin Connector."));
            if (!runtime.Start()) throw new InvalidOperationException();
            _ = Task.Run(() => DrainErrorsAsync(runtime.StandardError));
            await ReadEventsAsync(runtime.StandardOutput);
        }
        catch
        {
            runtime?.Dispose();
            runtime = null;
            SetStatus("Connector runtime unavailable", "Update Otterin Connector from Microsoft Store, then reopen it.");
        }
    }

    private static async Task DrainErrorsAsync(StreamReader reader)
    {
        var buffer = new char[1024];
        while (await reader.ReadAsync(buffer.AsMemory()) > 0) Array.Clear(buffer);
    }

    private async Task ReadEventsAsync(StreamReader reader)
    {
        while (true)
        {
            var line = await reader.ReadLineAsync();
            if (line is null) break;
            if (string.IsNullOrEmpty(line) || line.Length > MaximumIpcLineCharacters) continue;
            ConnectorEvent? connectorEvent;
            try
            {
                connectorEvent = JsonSerializer.Deserialize<ConnectorEvent>(line);
            }
            catch (JsonException)
            {
                continue;
            }
            if (connectorEvent is not null) BeginInvoke(() => HandleEvent(connectorEvent));
        }
    }

    private void HandleEvent(ConnectorEvent connectorEvent)
    {
        switch (connectorEvent.Type)
        {
            case "ready":
                SetStatus(
                    "Ready to connect",
                    connectorEvent.CliDetected != true
                        ? "Tailscale connected · Install Devin for Terminal to access local sessions. Pairing is available."
                        : connectorEvent.SessionDiscoveryEnabled == true
                            ? "Tailscale connected · Devin for Terminal ready"
                            : "Tailscale connected · Devin for Terminal is starting. Pairing is available and sessions reconnect automatically.");
                break;
            case "pairing_offer" when !string.IsNullOrWhiteSpace(connectorEvent.Payload):
                RenderQr(connectorEvent.Payload);
                break;
            case "pairing_review" when connectorEvent.PairingId is not null:
                ReviewPairing(connectorEvent);
                break;
            case "pairing_complete":
                showingPairedNotice = true;
                qrImage.Visible = false;
                SetStatus(
                    "iPhone paired",
                    "Turn on what it may do below. To pair another iPhone, click Show pairing code.");
                regenerateButton.Text = "Show pairing code";
                MessageBox.Show(
                    this,
                    "Your iPhone is paired. Next, turn on what it may do under Paired iPhones: View sessions, Send prompts and Start sessions.",
                    "iPhone paired",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Information);
                break;
            case "devices":
                RenderDevices(connectorEvent.Devices ?? []);
                break;
            case "mailbox" when connectorEvent.Mailbox is not null:
                RenderMailbox(connectorEvent.Mailbox);
                break;
            case "mailbox_audit":
                if (connectorEvent.Action is "poll_failed" or "reply_failed")
                    mailboxNotice.Text = "Check the mailbox token, organization, and Devin permissions.";
                break;
            case "error" when connectorEvent.Code == "mailbox_failed":
                ShowMailboxError("Could not update the Bot mailbox. Check the fields and try again.");
                break;
            case "error" when connectorEvent.Code == "mailbox_access_unavailable":
                ShowMailboxError("This access request expired or was already decided.");
                break;
            case "error" when connectorEvent.Code == "mailbox_access_same_creator":
                ShowMailboxError(SameBotRequests);
                break;
            case "error":
                if (connectorEvent.Code == "pairing_expired")
                {
                    showingPairedNotice = false;
                    qrImage.Visible = true;
                    regenerateButton.Text = "Generate new code";
                }
                SetStatus("Needs attention", ErrorCopy(connectorEvent.Code));
                break;
        }
    }

    private void ShowMailboxError(string message)
    {
        mailboxNotice.Text = message;
        SelectPage(1);
        botPage.ScrollControlIntoView(mailboxNotice);
    }

    private void UpdateMailboxRequestCount(int count)
    {
        navigationButtons[1].Text = count > 0 ? $"Bot access ({count})" : "Bot access";
        navigationButtons[1].AccessibleName = navigationButtons[1].Text;
    }

    private void RenderMailbox(ConnectorMailbox mailbox)
    {
        UpdateMailboxRequestCount(mailbox.AccessRequests.Count(request => !request.Expired));
        mailboxNotice.Text = "";
        while (mailboxPanel.Controls.Count > 0) mailboxPanel.Controls[0].Dispose();
        mailboxPanel.Controls.Add(new Label { Text = mailbox.Configured ? "Enabled" : "Off", AutoSize = true });
        var orgId = new TextBox { Width = 380, PlaceholderText = "Devin organization ID", AccessibleName = "Devin organization ID" };
        var pat = new TextBox { Width = 380, UseSystemPasswordChar = true, AccessibleName = "Devin personal access token" };
        var phone = new CheckBox { Text = "Allow paired iPhones to manage grants", AutoSize = true, Checked = mailbox.PhoneManagement };
        var save = new Button { Text = "Save mailbox configuration", AutoSize = true };
        save.Click += async (_, _) =>
        {
            var credentials = new { orgId = orgId.Text.Trim(), pat = pat.Text, phoneManagement = phone.Checked };
            pat.Clear();
            await SendCommandAsync(new { version = 1, type = "mailbox_configure", credentials });
        };
        mailboxPanel.Controls.Add(orgId);
        mailboxPanel.Controls.Add(new Label { Text = "Devin personal access token", AutoSize = true });
        mailboxPanel.Controls.Add(pat);
        mailboxPanel.Controls.Add(phone);
        mailboxPanel.Controls.Add(save);
        if (!mailbox.Configured) return;
        var disconnect = new Button { Text = "Disconnect mailbox", AutoSize = true };
        disconnect.Click += async (_, _) =>
        {
            if (MessageBox.Show(this, "Disconnect mailbox and clear all grants?", "Bot mailbox", MessageBoxButtons.YesNo) == DialogResult.Yes)
                await SendCommandAsync(new { version = 1, type = "mailbox_disconnect" });
        };
        mailboxPanel.Controls.Add(disconnect);
        mailboxPanel.Controls.Add(new TextBox { Text = mailbox.Tag, ReadOnly = true, Width = 380, AccessibleName = "Mailbox tag" });
        var copyCheckIn = new Button { Text = "Copy Bot check-in message", AutoSize = true };
        copyCheckIn.Click += (_, _) =>
        {
            try
            {
                Clipboard.SetText($"In a dedicated Cloud session tagged {mailbox.Tag}, post the following as a Devin-authored message, replacing the example Bot ID and name with your own:\n"
                    + "OTTERIN_MAILBOX_V1 {\"action\":\"hello\",\"botId\":\"bot-YOUR-ID\",\"name\":\"Your name\"}");
                copyCheckIn.Text = "Bot check-in message copied";
            }
            catch (System.Runtime.InteropServices.ExternalException)
            {
                mailboxNotice.Text = "Could not copy the Bot check-in message. Try again.";
            }
        };
        mailboxPanel.Controls.Add(copyCheckIn);
        if (mailbox.AccessRequests.Count > 0) RenderMailboxAccessRequests(mailbox);
        foreach (var grant in mailbox.Grants)
        {
            var scope = mailbox.Workspaces.FirstOrDefault(item => item.Id == grant.WorkspaceId)?.Name ?? "Workspace unavailable";
            var actions = string.Join(" · ", new[] { grant.Status ? "Read status" : "", grant.Start ? "Request starts (iPhone approval)" : "" }.Where(action => action.Length > 0));
            var card = new ConnectorCard();
            card.Controls.Add(ConnectorTheme.Heading(string.IsNullOrWhiteSpace(grant.Name) ? "Connected Bot" : grant.Name));
            card.Controls.Add(new Label { Text = $"Workspace: {scope}", AutoSize = true });
            card.Controls.Add(ConnectorTheme.Caption(actions));
            card.Controls.Add(ConnectorTheme.Caption($"Expires {DateTimeOffset.FromUnixTimeMilliseconds(grant.ExpiresAt).LocalDateTime:MMM d, yyyy 'at' h:mm tt}"));
            var details = new FlowLayoutPanel
            {
                AutoSize = true, FlowDirection = FlowDirection.TopDown, WrapContents = false, Visible = false,
            };
            foreach (var (label, value) in new[]
            {
                ("Bot ID", grant.BotId), ("Creator ID", grant.UserId),
                ("Session ID", grant.CloudSessionId), ("Granted workspace ID", grant.WorkspaceId),
            })
            {
                details.Controls.Add(ConnectorTheme.Caption(label));
                details.Controls.Add(new TextBox { Text = value, ReadOnly = true, Width = 380, AccessibleName = label });
            }
            var showDetails = new Button { Text = "Show details", AutoSize = true };
            showDetails.Click += (_, _) =>
            {
                details.Visible = !details.Visible;
                showDetails.Text = details.Visible ? "Hide details" : "Show details";
            };
            var revoke = new Button { Text = "Revoke access", AutoSize = true };
            revoke.Click += async (_, _) => await SendCommandAsync(new { version = 1, type = "mailbox_revoke", userId = grant.UserId });
            var buttons = new FlowLayoutPanel { AutoSize = true, WrapContents = true };
            buttons.Controls.Add(showDetails);
            buttons.Controls.Add(revoke);
            card.Controls.Add(buttons);
            card.Controls.Add(details);
            mailboxPanel.Controls.Add(card);
        }
        RenderManualMailboxGrant(mailbox.Workspaces);
    }

    private void RenderMailboxAccessRequests(ConnectorMailbox mailbox)
    {
        var panel = new ConnectorCard();
        var workspaces = new ComboBox { DropDownStyle = ComboBoxStyle.DropDownList, Width = 380, AccessibleName = "Workspace for access requests" };
        foreach (var workspace in mailbox.Workspaces) workspaces.Items.Add(workspace);
        var selected = mailbox.Workspaces.FindIndex(workspace => workspace.Id == accessWorkspaceId);
        if (workspaces.Items.Count > 0) workspaces.SelectedIndex = Math.Max(selected, 0);
        var status = new CheckBox { Text = "Read workspace status", AutoSize = true, Checked = accessStatus };
        var start = new CheckBox { Text = "Request starts (iPhone approval required)", AutoSize = true, Checked = accessStart };
        var days = new NumericUpDown { Minimum = 1, Maximum = 30, Value = accessDays, AccessibleName = "Access expires in days" };
        bool CanAllow() => workspaces.SelectedItem is MailboxWorkspace && (status.Checked || start.Checked);
        object Scope(MailboxWorkspace workspace) => new
        {
            workspaceId = workspace.Id, status = status.Checked, start = start.Checked, durationDays = (int)days.Value,
        };

        panel.Controls.Add(new Label { Text = "Bot access requests", AutoSize = true });
        panel.Controls.Add(new Label
        {
            Text = workspaces.Items.Count == 0 ? "No workspace available" : "Grant settings for the requests below",
            AutoSize = true,
        });
        panel.Controls.Add(workspaces);
        panel.Controls.Add(status);
        panel.Controls.Add(start);
        panel.Controls.Add(new Label { Text = "Expires in days", AutoSize = true });
        panel.Controls.Add(days);

        MailboxAccessRequest[] ActiveRequests() => mailbox.AccessRequests.Where(request => !request.Expired).ToArray();
        bool HasSameCreator(MailboxAccessRequest[] active) =>
            active.All(request => request.CreatorGroup.HasValue)
                ? active.Select(request => request.CreatorGroup).Distinct().Count() != active.Length
                : mailbox.HasSameCreatorAccessRequests;
        var allowAll = new Button { Text = "Allow all", AutoSize = true };
        var sameCreatorNote = new Label { Text = SameBotRequests, AutoSize = true, MaximumSize = new Size(420, 0) };
        allowAll.Click += async (_, _) =>
        {
            var active = ActiveRequests();
            if (!CanAllow() || active.Length < 2 || HasSameCreator(active) ||
                workspaces.SelectedItem is not MailboxWorkspace workspace) return;
            var command = new
            {
                action = "allow_all_access", requestIds = active.Select(request => request.Id).ToArray(),
                scope = Scope(workspace),
            };
            await SendCommandAsync(new { version = 1, type = "mailbox_access", command });
        };
        panel.Controls.Add(allowAll);
        panel.Controls.Add(sameCreatorNote);

        var actions = new List<(MailboxAccessRequest Request, FlowLayoutPanel Card, Button Allow, Button Dismiss)>();
        foreach (var request in mailbox.AccessRequests)
        {
            var card = new FlowLayoutPanel { FlowDirection = FlowDirection.TopDown, WrapContents = false, AutoSize = true };
            var heading = new FlowLayoutPanel { AutoSize = true, WrapContents = false };
            heading.Controls.Add(new Label
            {
                Text = StringInfo.GetNextTextElement(request.Name).ToUpperInvariant(), Size = new Size(32, 32),
                TextAlign = ContentAlignment.MiddleCenter, Tag = "avatar", UseMnemonic = false,
            });
            heading.Controls.Add(new Label
            {
                Text = $"{request.Name} wants access", AutoSize = true, UseMnemonic = false,
                MaximumSize = new Size(420, 0), Margin = new Padding(3, 7, 3, 0),
            });
            card.Controls.Add(heading);
            if (request.NameFromBot)
                card.Controls.Add(new Label { Text = "Name given by the Bot", AutoSize = true });
            if (request.SessionSuffix is { } suffix && request.CheckedInAt is long checkedInAt)
            {
                var time = DateTimeOffset.FromUnixTimeMilliseconds(checkedInAt).ToLocalTime().ToString("t", CultureInfo.CurrentCulture);
                card.Controls.Add(new Label { Text = $"Session …{suffix} · {time}", AutoSize = true });
            }
            if (request.ReplacesGrant)
                card.Controls.Add(new Label { Text = "Allowing replaces this Bot's current grant", AutoSize = true });
            var row = new FlowLayoutPanel { AutoSize = true, WrapContents = false };
            var allow = new Button { Text = "Allow", AccessibleName = $"Allow {request.Name}", AutoSize = true };
            var dismiss = new Button { Text = "Dismiss", AccessibleName = $"Dismiss {request.Name}", AutoSize = true };
            allow.Click += async (_, _) =>
            {
                if (!CanAllow() || request.Expired || workspaces.SelectedItem is not MailboxWorkspace workspace) return;
                var command = new { action = "allow_access", requestId = request.Id, scope = Scope(workspace) };
                await SendCommandAsync(new { version = 1, type = "mailbox_access", command });
            };
            dismiss.Click += async (_, _) =>
            {
                if (request.Expired) return;
                var command = new { action = "dismiss_access", requestId = request.Id };
                await SendCommandAsync(new { version = 1, type = "mailbox_access", command });
            };
            row.Controls.Add(allow);
            row.Controls.Add(dismiss);
            card.Controls.Add(row);
            panel.Controls.Add(card);
            actions.Add((request, card, allow, dismiss));
        }

        void UpdateAccessActions()
        {
            var canAllow = CanAllow();
            var active = ActiveRequests();
            UpdateMailboxRequestCount(active.Length);
            var sameCreator = HasSameCreator(active);
            panel.Visible = active.Length > 0;
            allowAll.Visible = active.Length > 1;
            allowAll.Enabled = canAllow && active.Length > 1 && !sameCreator;
            sameCreatorNote.Visible = active.Length > 1 && sameCreator;
            foreach (var action in actions)
            {
                var expired = action.Request.Expired;
                action.Allow.Enabled = canAllow && !expired;
                action.Dismiss.Enabled = !expired;
                action.Card.Visible = !expired;
            }
        }
        workspaces.SelectedIndexChanged += (_, _) =>
        {
            accessWorkspaceId = (workspaces.SelectedItem as MailboxWorkspace)?.Id;
            UpdateAccessActions();
        };
        status.CheckedChanged += (_, _) => { accessStatus = status.Checked; UpdateAccessActions(); };
        start.CheckedChanged += (_, _) => { accessStart = start.Checked; UpdateAccessActions(); };
        days.ValueChanged += (_, _) => accessDays = days.Value;

        var timer = new System.Windows.Forms.Timer { Interval = 1000 };
        timer.Tick += (_, _) => UpdateAccessActions();
        panel.Disposed += (_, _) => timer.Dispose();
        mailboxPanel.Controls.Add(panel);
        UpdateAccessActions();
        timer.Start();
    }

    private void RenderManualMailboxGrant(List<MailboxWorkspace> availableWorkspaces)
    {
        var disclosure = new Button
        {
            Text = "Add manually", AutoSize = true,
        };
        if (manualGrantExpanded) disclosure.Text = "Hide manual setup";
        var panel = new FlowLayoutPanel
        {
            FlowDirection = FlowDirection.TopDown, WrapContents = false, AutoSize = true, Visible = manualGrantExpanded,
        };
        disclosure.Click += (_, _) =>
        {
            panel.Visible = manualGrantExpanded = !manualGrantExpanded;
            disclosure.Text = manualGrantExpanded ? "Hide manual setup" : "Add manually";
        };
        mailboxPanel.Controls.Add(disclosure);
        mailboxPanel.Controls.Add(panel);
        var botId = new TextBox { Width = 380, PlaceholderText = "Bot ID", AccessibleName = "Bot ID" };
        var userId = new TextBox { Width = 380, PlaceholderText = "Devin creator user ID", AccessibleName = "Devin creator user ID" };
        var session = new TextBox { Width = 380, PlaceholderText = "Cloud session ID", AccessibleName = "Cloud session ID" };
        var workspaces = new ComboBox { DropDownStyle = ComboBoxStyle.DropDownList, Width = 380, AccessibleName = "Workspace" };
        var workspaceId = new TextBox { ReadOnly = true, Width = 440, AccessibleName = "Selected workspace ID" };
        foreach (var workspace in availableWorkspaces) workspaces.Items.Add(workspace);
        var status = new CheckBox { Text = "Read workspace status", AutoSize = true, Checked = true };
        var start = new CheckBox { Text = "Request starts (iPhone approval required)", AutoSize = true };
        var days = new NumericUpDown { Minimum = 1, Maximum = 30, Value = 1, AccessibleName = "Expires in days" };
        var grantButton = new Button { Text = "Save grant", AutoSize = true };
        var validation = new Label { AutoSize = true, MaximumSize = new Size(470, 0), AccessibleName = "Grant validation" };
        var botIdEdited = false;
        string? GrantError() => GetManualGrantError(
            botId.Text.Trim(), userId.Text.Trim(), session.Text.Trim(),
            (workspaces.SelectedItem as MailboxWorkspace)?.Id, status.Checked, start.Checked, days.Value
        );
        void UpdateManualGrant()
        {
            var error = GrantError();
            validation.Text = error ?? "";
            validation.Visible = botIdEdited && error is not null;
            grantButton.Enabled = error is null;
        }
        botId.TextChanged += (_, _) =>
        {
            botIdEdited = true;
            UpdateManualGrant();
        };
        userId.TextChanged += (_, _) => UpdateManualGrant();
        session.TextChanged += (_, _) => UpdateManualGrant();
        workspaces.SelectedIndexChanged += (_, _) =>
        {
            workspaceId.Text = (workspaces.SelectedItem as MailboxWorkspace)?.Id ?? "";
            UpdateManualGrant();
        };
        status.CheckedChanged += (_, _) => UpdateManualGrant();
        start.CheckedChanged += (_, _) => UpdateManualGrant();
        days.ValueChanged += (_, _) => UpdateManualGrant();
        grantButton.Click += async (_, _) =>
        {
            if (workspaces.SelectedItem is not MailboxWorkspace workspace || GrantError() is not null) return;
            await SendCommandAsync(new
            {
                version = 1,
                type = "mailbox_grant",
                grant = new
                {
                    botId = botId.Text.Trim(), userId = userId.Text.Trim(), cloudSessionId = session.Text.Trim(),
                    workspaceId = workspace.Id, status = status.Checked, start = start.Checked,
                    expiresAt = DateTimeOffset.UtcNow.AddDays((double)days.Value).ToUnixTimeMilliseconds(),
                },
            });
        };
        panel.Controls.Add(botId);
        panel.Controls.Add(userId);
        panel.Controls.Add(session);
        panel.Controls.Add(new Label { Text = "Workspace", AutoSize = true });
        panel.Controls.Add(workspaces);
        panel.Controls.Add(new Label { Text = "Workspace ID", AutoSize = true });
        panel.Controls.Add(workspaceId);
        panel.Controls.Add(status);
        panel.Controls.Add(start);
        panel.Controls.Add(new Label { Text = "Expires in days", AutoSize = true });
        panel.Controls.Add(days);
        panel.Controls.Add(validation);
        panel.Controls.Add(grantButton);
        UpdateManualGrant();
    }

    private static string? GetManualGrantError(string botId, string userId, string sessionId, string? workspaceId,
        bool status, bool start, decimal days)
    {
        if (!Regex.IsMatch(botId, @"\Abot-[A-Za-z0-9_-]{1,124}\z"))
            return "Bot ID must start with bot- and contain 5 to 128 letters, numbers, hyphens, or underscores.";
        if (!Regex.IsMatch(userId, @"\A[A-Za-z0-9_-]{1,128}\z"))
            return "Devin creator user ID must contain 1 to 128 letters, numbers, hyphens, or underscores.";
        if (!Regex.IsMatch(sessionId, @"\Adevin-[A-Za-z0-9_-]{0,122}\z"))
            return "Cloud session ID must start with devin- and contain at most 128 letters, numbers, hyphens, or underscores.";
        if (workspaceId is null || !Regex.IsMatch(workspaceId, @"\Aworkspace_[A-Za-z0-9_-]{43}\z"))
            return "Choose an available workspace.";
        if (!status && !start) return "Choose at least one action.";
        if (days is < 1 or > 30 || days != decimal.Truncate(days)) return "Enter an expiry from 1 to 30 days.";
        return null;
    }

    private void RenderQr(string payload)
    {
        try
        {
            var replacement = QrCodeRenderer.Render(payload);
            var prior = qrImage.Image;
            qrImage.Image = replacement;
            qrImage.Visible = !showingPairedNotice;
            qrImage.Invalidate();
            qrImage.Update();
            prior?.Dispose();
            if (!showingPairedNotice)
            {
                SetStatus("Ready to connect", "Scan this pairing code with Otterin on your iPhone.");
            }
        }
        catch (Exception)
        {
            qrImage.Image?.Dispose();
            qrImage.Image = null;
            SetStatus("Pairing code unavailable", "Generate a new code, then try again.");
        }
    }

    private void ReviewPairing(ConnectorEvent connectorEvent)
    {
        var choice = MessageBox.Show(
            this,
            $"Allow {connectorEvent.DeviceName ?? "this iPhone"} to discover local sessions? You can grant history, steering, and session creation separately after pairing.",
            "Pair this iPhone?",
            MessageBoxButtons.YesNo,
            MessageBoxIcon.Question);
        _ = SendCommandAsync(new
        {
            version = 1,
            type = choice == DialogResult.Yes ? "approve" : "deny",
            pairingId = connectorEvent.PairingId,
            allowSessionContent = choice == DialogResult.Yes,
        });
    }

    private void RenderDevices(IReadOnlyList<ConnectorDevice> devices)
    {
        buildingDeviceCards = true;
        devicesList.SuspendLayout();
        try
        {
            foreach (Control oldCard in devicesList.Controls.Cast<Control>().ToArray())
            {
                devicesList.Controls.Remove(oldCard);
                oldCard.Dispose();
            }
            foreach (var device in devices.OrderByDescending(item => item.PairedAt))
            {
                devicesList.Controls.Add(CreateDeviceCard(device));
            }
        }
        finally
        {
            devicesList.ResumeLayout();
            buildingDeviceCards = false;
        }

        var hasDevices = devices.Count > 0;
        devicesTitle.Visible = hasDevices;
        devicesList.Visible = hasDevices;
    }

    private FlowLayoutPanel CreateDeviceCard(ConnectorDevice device)
    {
        var isActive = device.Status == "active";
        var card = new ConnectorCard
        {
            AutoSize = true,
            AutoSizeMode = AutoSizeMode.GrowAndShrink,
            FlowDirection = FlowDirection.TopDown,
            WrapContents = false,
            Padding = new Padding(20),
            Margin = new Padding(0, 0, 0, 10),
        };
        var nameLabel = new Label
        {
            Text = device.DeviceName,
            AutoSize = true,
            MaximumSize = new Size(458, 0),
            Font = new Font("Segoe UI", 12, FontStyle.Bold),
            Margin = new Padding(0, 0, 0, 4),
        };
        var pairedLabel = new Label
        {
            Text = $"Paired {DateTimeOffset.FromUnixTimeMilliseconds(device.PairedAt).LocalDateTime.ToString("g")}",
            AutoSize = true,
            ForeColor = Color.DimGray,
            Margin = Padding.Empty,
        };
        var viewSessions = new CheckBox
        {
            Text = "View sessions",
            AutoSize = true,
            Checked = device.AllowSessionContent,
            Enabled = isActive,
            Margin = new Padding(0, 4, 0, 0),
        };
        var sendPrompts = new CheckBox
        {
            Text = "Send prompts",
            AutoSize = true,
            Checked = device.AllowSessionPrompt,
            Enabled = isActive,
            Margin = new Padding(0, 4, 0, 0),
        };
        var startSessions = new CheckBox
        {
            Text = "Start sessions",
            AutoSize = true,
            Checked = device.AllowSessionCreate,
            Enabled = isActive,
            Margin = new Padding(0, 4, 0, 0),
        };
        var autoApprove = new CheckBox
        {
            Text = "Allow auto-approve",
            AutoSize = true,
            Checked = device.AllowSessionAutoApprove,
            Enabled = isActive,
            Margin = new Padding(0, 4, 0, 0),
        };

        card.Controls.Add(nameLabel);
        card.Controls.Add(pairedLabel);
        if (!isActive)
        {
            card.Controls.Add(new Label
            {
                Text = "Revoked",
                AutoSize = true,
                ForeColor = Color.DimGray,
                Margin = new Padding(0, 2, 0, 0),
            });
        }
        card.Controls.Add(viewSessions);
        card.Controls.Add(sendPrompts);
        card.Controls.Add(startSessions);
        card.Controls.Add(autoApprove);

        if (isActive)
        {
            EventHandler savePermissions = async (_, _) =>
            {
                if (buildingDeviceCards) return;
                await SaveSelectedPermissionsAsync(
                    device.DeviceId,
                    viewSessions.Checked,
                    sendPrompts.Checked,
                    startSessions.Checked,
                    autoApprove.Checked);
            };
            viewSessions.CheckedChanged += savePermissions;
            sendPrompts.CheckedChanged += savePermissions;
            startSessions.CheckedChanged += savePermissions;
            autoApprove.CheckedChanged += savePermissions;

            var revokeButton = new Button
            {
                Text = "Revoke this iPhone",
                AutoSize = true,
                Margin = new Padding(0, 8, 0, 0),
            };
            revokeButton.Click += async (_, _) => await RevokeSelectedDeviceAsync(device.DeviceId);
            card.Controls.Add(revokeButton);
        }

        return card;
    }

    private async Task SaveSelectedPermissionsAsync(
        string deviceId,
        bool allowSessionContent,
        bool allowSessionPrompt,
        bool allowSessionCreate,
        bool allowSessionAutoApprove)
    {
        await SendCommandAsync(new
        {
            version = 1,
            type = "update_device",
            deviceId,
            allowSessionContent,
            allowSessionPrompt,
            allowSessionCreate,
            allowSessionAutoApprove,
        });
    }

    private async Task RevokeSelectedDeviceAsync(string deviceId)
    {
        if (MessageBox.Show(this, "Revoke this iPhone?", "Confirm revocation", MessageBoxButtons.YesNo, MessageBoxIcon.Warning) != DialogResult.Yes) return;
        await SendCommandAsync(new { version = 1, type = "revoke_device", deviceId });
    }

    private async Task SendCommandAsync(object command)
    {
        var input = runtime?.StandardInput;
        if (input is null || runtime?.HasExited != false) return;
        var line = JsonSerializer.Serialize(command);
        if (line.Length > MaximumIpcLineCharacters) return;
        await writeLock.WaitAsync();
        try
        {
            await input.WriteLineAsync(line);
            await input.FlushAsync();
        }
        catch (IOException)
        {
            SetStatus("Needs attention", "The Connector runtime is unavailable.");
        }
        finally
        {
            writeLock.Release();
        }
    }

    private void SetStatus(string title, string detail)
    {
        statusLabel.Text = title;
        detailLabel.Text = detail;
    }

    private static string ErrorCopy(string? code) => code switch
    {
        "tailscale_unavailable" => "Connect this PC to Tailscale, then reopen Connector.",
        "unsupported_platform" => "This Windows version is not supported.",
        _ => "Connector could not start. Confirm Tailscale and Devin for Terminal are available.",
    };

    private void HandleFormClosing(object? sender, FormClosingEventArgs eventArgs)
    {
        if (exiting) return;
        if (eventArgs.CloseReason is CloseReason.WindowsShutDown
            or CloseReason.TaskManagerClosing
            or CloseReason.ApplicationExitCall)
        {
            exiting = true;
            trayIcon.Visible = false;
            return;
        }
        eventArgs.Cancel = true;
        Hide();
        trayIcon.ShowBalloonTip(1500, "Otterin Connector", "Connector remains available from the notification area.", ToolTipIcon.Info);
    }

    private void RestoreWindow()
    {
        Show();
        WindowState = FormWindowState.Normal;
        Activate();
    }

    private async Task ExitAsync()
    {
        exiting = true;
        await SendCommandAsync(new { version = 1, type = "shutdown" });
        if (runtime?.HasExited == false && !runtime.WaitForExit(2000)) runtime.Kill(entireProcessTree: true);
        trayIcon.Visible = false;
        Close();
        Application.Exit();
    }

    private async Task InitializeLaunchAtLoginAsync()
    {
        launchAtLoginInitializing = true;
        try
        {
            if (!IsPackaged())
            {
                launchAtLogin.Checked = IsRegistryLaunchAtLoginEnabled();
                return;
            }

            var startupTask = await global::Windows.ApplicationModel.StartupTask.GetAsync(StartupTaskId);
            launchAtLogin.Checked =
                startupTask.State == global::Windows.ApplicationModel.StartupTaskState.Enabled;
        }
        catch
        {
            launchAtLogin.Checked = false;
            launchAtLogin.Enabled = false;
            launchAtLogin.Text = "Open at sign in is unavailable for this installation";
        }
        finally
        {
            launchAtLoginInitializing = false;
        }
    }

    private StoreContext GetStoreContext()
    {
        if (!IsStorePackage()) throw new InvalidOperationException();
        if (storeContext is not null) return storeContext;
        var context = StoreContext.GetDefault();
        global::WinRT.Interop.InitializeWithWindow.Initialize(context, Handle);
        storeContext = context;
        return context;
    }

    private async Task CheckForUpdatesAsync()
    {
        checkUpdatesButton.Enabled = false;
        installUpdateButton.Visible = false;
        releasesButton.Visible = false;
        availableUpdates = [];
        updateStatusLabel.Text = "Checking for updates…";
        try
        {
            availableUpdates = await GetStoreContext().GetAppAndOptionalStorePackageUpdatesAsync();
            installUpdateButton.Visible = availableUpdates.Count > 0;
            updateStatusLabel.Text = installUpdateButton.Visible
                ? "An update is available from Microsoft Store."
                : "You are up to date.";
        }
        catch
        {
            updateStatusLabel.Text = "Could not check for updates. Try again or open Microsoft Store.";
            releasesButton.Visible = true;
        }
        finally
        {
            checkUpdatesButton.Enabled = true;
        }
    }

    private async Task InstallUpdateAsync()
    {
        if (availableUpdates.Count == 0) return;
        checkUpdatesButton.Enabled = false;
        installUpdateButton.Enabled = false;
        releasesButton.Visible = false;
        updateStatusLabel.Text = "Installing update through Microsoft Store…";
        try
        {
            var result = await GetStoreContext().RequestDownloadAndInstallStorePackageUpdatesAsync(availableUpdates);
            if (result.OverallState == StorePackageUpdateState.Completed)
            {
                availableUpdates = [];
                installUpdateButton.Visible = false;
                updateStatusLabel.Text = "Update installed. Reopen Otterin Connector if Microsoft Store closes it.";
                return;
            }
            ShowStoreInstallFallback();
        }
        catch
        {
            ShowStoreInstallFallback();
        }
        finally
        {
            checkUpdatesButton.Enabled = true;
            installUpdateButton.Enabled = true;
        }
    }

    private void ShowStoreInstallFallback()
    {
        updateStatusLabel.Text = "The update did not complete. Try again or open Microsoft Store.";
        releasesButton.Visible = true;
    }

    private static bool IsStorePackage()
    {
        return IsPackaged() &&
            global::Windows.ApplicationModel.Package.Current.Id.FamilyName == StorePackageFamily;
    }

    private async Task HandleLaunchAtLoginChangedAsync()
    {
        if (launchAtLoginInitializing) return;
        if (!IsPackaged())
        {
            SetRegistryLaunchAtLogin(launchAtLogin.Checked);
            return;
        }

        launchAtLoginInitializing = true;
        try
        {
            var startupTask = await global::Windows.ApplicationModel.StartupTask.GetAsync(StartupTaskId);
            if (!launchAtLogin.Checked)
            {
                startupTask.Disable();
                return;
            }

            var state = await startupTask.RequestEnableAsync();
            if (state == global::Windows.ApplicationModel.StartupTaskState.Enabled) return;

            launchAtLogin.Checked = false;
            var detail =
                state == global::Windows.ApplicationModel.StartupTaskState.DisabledByUser
                    ? "Windows has disabled this startup task. Re-enable Otterin Connector in Settings > Apps > Startup."
                    : "Windows could not enable Otterin Connector at sign in on this PC.";
            MessageBox.Show(
                this,
                detail,
                "Open at sign in",
                MessageBoxButtons.OK,
                MessageBoxIcon.Information);
        }
        catch
        {
            launchAtLogin.Checked = false;
            MessageBox.Show(
                this,
                "Windows could not update the startup setting. Reopen Otterin Connector and try again.",
                "Open at sign in",
                MessageBoxButtons.OK,
                MessageBoxIcon.Warning);
        }
        finally
        {
            launchAtLoginInitializing = false;
        }
    }

    private static bool IsPackaged()
    {
        try
        {
            return !string.IsNullOrWhiteSpace(
                global::Windows.ApplicationModel.Package.Current.Id.Name);
        }
        catch (InvalidOperationException)
        {
            return false;
        }
    }

    private static bool IsRegistryLaunchAtLoginEnabled()
    {
        using var key = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Run", writable: false);
        return key?.GetValue(StartupValueName) is string;
    }

    private static void SetRegistryLaunchAtLogin(bool enabled)
    {
        using var key = Registry.CurrentUser.CreateSubKey(@"Software\Microsoft\Windows\CurrentVersion\Run", writable: true);
        if (enabled) key.SetValue(StartupValueName, $"\"{Application.ExecutablePath}\"");
        else key.DeleteValue(StartupValueName, throwOnMissingValue: false);
    }

    private static void OpenOfficialPage(string url)
    {
        try
        {
            Process.Start(new ProcessStartInfo { FileName = url, UseShellExecute = true });
        }
        catch
        {
            MessageBox.Show(
                "The official Otterin Connector page could not be opened.",
                "Otterin Connector",
                MessageBoxButtons.OK,
                MessageBoxIcon.Warning);
        }
    }
}

internal sealed class ConnectorEvent
{
    [JsonPropertyName("type")] public string? Type { get; init; }
    [JsonPropertyName("payload")] public string? Payload { get; init; }
    [JsonPropertyName("cliDetected")] public bool? CliDetected { get; init; }
    [JsonPropertyName("sessionDiscoveryEnabled")] public bool? SessionDiscoveryEnabled { get; init; }
    [JsonPropertyName("pairingId")] public string? PairingId { get; init; }
    [JsonPropertyName("deviceName")] public string? DeviceName { get; init; }
    [JsonPropertyName("devices")] public List<ConnectorDevice>? Devices { get; init; }
    [JsonPropertyName("code")] public string? Code { get; init; }
    [JsonPropertyName("mailbox")] public ConnectorMailbox? Mailbox { get; init; }
    [JsonPropertyName("action")] public string? Action { get; init; }
}

internal sealed class ConnectorMailbox
{
    [JsonPropertyName("configured")] public bool Configured { get; init; }
    [JsonPropertyName("phoneManagement")] public bool PhoneManagement { get; init; }
    [JsonPropertyName("tag")] public required string Tag { get; init; }
    [JsonPropertyName("workspaces")] public List<MailboxWorkspace> Workspaces { get; init; } = [];
    [JsonPropertyName("grants")] public List<MailboxGrant> Grants { get; init; } = [];
    [JsonPropertyName("accessRequests")] public List<MailboxAccessRequest> AccessRequests { get; init; } = [];
    [JsonPropertyName("hasSameCreatorAccessRequests")] public bool HasSameCreatorAccessRequests { get; init; }
}

internal sealed class MailboxAccessRequest
{
    [JsonPropertyName("id")] public required string Id { get; init; }
    [JsonPropertyName("name")] public required string Name { get; init; }
    [JsonPropertyName("nameFromBot")] public bool NameFromBot { get; init; }
    [JsonPropertyName("sessionSuffix")] public string? SessionSuffix { get; init; }
    [JsonPropertyName("checkedInAt")] public long? CheckedInAt { get; init; }
    [JsonPropertyName("creatorGroup")] public int? CreatorGroup { get; init; }
    [JsonPropertyName("replacesGrant")] public bool ReplacesGrant { get; init; }
    [JsonPropertyName("expiresAt")] public long ExpiresAt { get; init; }
    public bool Expired => ExpiresAt <= DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
}

internal sealed class MailboxWorkspace
{
    [JsonPropertyName("id")] public required string Id { get; init; }
    [JsonPropertyName("name")] public required string Name { get; init; }
    public override string ToString() => $"{Name} · {Id[^8..]}";
}

internal sealed class MailboxGrant
{
    [JsonPropertyName("name")] public string? Name { get; init; }
    [JsonPropertyName("botId")] public required string BotId { get; init; }
    [JsonPropertyName("userId")] public required string UserId { get; init; }
    [JsonPropertyName("cloudSessionId")] public required string CloudSessionId { get; init; }
    [JsonPropertyName("workspaceId")] public required string WorkspaceId { get; init; }
    [JsonPropertyName("status")] public bool Status { get; init; }
    [JsonPropertyName("start")] public bool Start { get; init; }
    [JsonPropertyName("expiresAt")] public long ExpiresAt { get; init; }
}

internal sealed class ConnectorDevice
{
    [JsonPropertyName("deviceId")] public required string DeviceId { get; init; }
    [JsonPropertyName("deviceName")] public required string DeviceName { get; init; }
    [JsonPropertyName("pairedAt")] public long PairedAt { get; init; }
    [JsonPropertyName("status")] public required string Status { get; init; }
    [JsonPropertyName("allowSessionContent")] public bool AllowSessionContent { get; init; }
    [JsonPropertyName("allowSessionPrompt")] public bool AllowSessionPrompt { get; init; }
    [JsonPropertyName("allowSessionCreate")] public bool AllowSessionCreate { get; init; }
    [JsonPropertyName("allowSessionAutoApprove")] public bool AllowSessionAutoApprove { get; init; }
}
