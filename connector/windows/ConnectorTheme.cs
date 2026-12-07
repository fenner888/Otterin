using System.Drawing.Drawing2D;
using System.Reflection;

namespace DevinX.Connector.Windows;

// Native equivalents of src/theme/tokens.ts: surface0/1/2, textHi/Mid,
// brand, brandText, border and companionStageSurface. Keep that file canonical.
internal static class ConnectorTheme
{
    internal static bool HighContrast => SystemInformation.HighContrast;
    internal static Color Canvas => HighContrast ? SystemColors.Window : Color.FromArgb(20, 20, 20);
    internal static Color Surface => HighContrast ? SystemColors.Window : Color.FromArgb(31, 31, 31);
    internal static Color Text => HighContrast ? SystemColors.WindowText : Color.FromArgb(242, 242, 242);
    internal static Color Muted => HighContrast ? SystemColors.WindowText : Color.FromArgb(173, 173, 173);
    internal static Color Accent => HighContrast ? SystemColors.Highlight : Color.FromArgb(68, 137, 255);
    internal static Color Border => HighContrast ? SystemColors.WindowText : Color.FromArgb(62, 62, 62);

    internal static Image LoadImage(string name)
    {
        using var stream = Assembly.GetExecutingAssembly().GetManifestResourceStream($"Otterin.Brand.{name}")
            ?? throw new InvalidOperationException("The bundled Otterin artwork is missing.");
        using var source = Image.FromStream(stream);
        return new Bitmap(source);
    }

    internal static Icon LoadIcon()
    {
        using var stream = Assembly.GetExecutingAssembly().GetManifestResourceStream("Otterin.Brand.connector.ico")
            ?? throw new InvalidOperationException("The bundled Otterin icon is missing.");
        using var source = new Icon(stream, new Size(32, 32));
        return (Icon)source.Clone();
    }

    internal static Image LoadWordmark(string name)
    {
        using var source = (Bitmap)LoadImage(name);
        var left = source.Width;
        var top = source.Height;
        var right = 0;
        var bottom = 0;
        for (var y = 0; y < source.Height; y++)
            for (var x = 0; x < source.Width; x++)
                if (source.GetPixel(x, y).A > 0)
                {
                    left = Math.Min(left, x);
                    top = Math.Min(top, y);
                    right = Math.Max(right, x + 1);
                    bottom = Math.Max(bottom, y + 1);
                }
        return right > left && bottom > top
            ? source.Clone(Rectangle.FromLTRB(left, top, right, bottom), source.PixelFormat)
            : new Bitmap(source);
    }

    internal static Label Heading(string text) => new()
    {
        Text = text, AutoSize = true, Font = new Font("Segoe UI", 16, FontStyle.Bold),
        Margin = new Padding(0, 0, 0, 10),
    };

    internal static Label Caption(string text) => new()
    {
        Text = text, AutoSize = true, ForeColor = Muted, Margin = new Padding(0, 0, 0, 12),
    };

    internal static void StyleButton(Button button, bool primary = false)
    {
        button.FlatStyle = FlatStyle.Flat;
        button.FlatAppearance.BorderSize = 1;
        button.FlatAppearance.BorderColor = primary ? Accent : Border;
        button.FlatAppearance.MouseOverBackColor = HighContrast ? SystemColors.Highlight
            : primary ? Color.FromArgb(92, 154, 255) : Color.FromArgb(48, 48, 48);
        button.FlatAppearance.MouseDownBackColor = HighContrast ? SystemColors.Highlight
            : primary ? Color.FromArgb(51, 110, 230) : Color.FromArgb(55, 55, 55);
        button.UseVisualStyleBackColor = HighContrast;
        button.BackColor = primary ? Accent : Surface;
        // Dark text on the brand fill meets normal-text contrast, unlike white.
        button.ForeColor = primary ? (HighContrast ? SystemColors.HighlightText : Color.Black) : Text;
        button.Padding = new Padding(12, 6, 12, 6);
        button.MinimumSize = new Size(0, 40);
        button.Margin = new Padding(0, 4, 8, 4);
        button.Cursor = Cursors.Hand;
    }

    internal static void Apply(Control control)
    {
        switch (control)
        {
            case Button button:
                StyleButton(button, button.Text is "Allow" or "Allow all" or "Save mailbox configuration" or "Save grant");
                break;
            case TextBoxBase:
            case ComboBox:
            case NumericUpDown:
                control.BackColor = Canvas;
                control.ForeColor = Text;
                control.Margin = new Padding(0, 4, 0, 10);
                break;
            case Label label:
                label.ForeColor = label.ForeColor == Color.DimGray || label.ForeColor == Muted ? Muted : Text;
                if (label.Tag is "avatar")
                {
                    label.BackColor = Accent;
                    label.ForeColor = HighContrast ? SystemColors.HighlightText : Color.Black;
                }
                label.UseMnemonic = false;
                break;
            case CheckBox checkBox:
                checkBox.ForeColor = Text;
                checkBox.Margin = new Padding(0, 6, 0, 8);
                break;
        }
        foreach (Control child in control.Controls) Apply(child);
        // Mailbox and phone cards arrive after startup; style their real controls too.
        control.ControlAdded += (_, args) => { if (args.Control is not null) Apply(args.Control); };
    }
}

internal sealed class ConnectorCard : FlowLayoutPanel
{
    internal ConnectorCard()
    {
        FlowDirection = FlowDirection.TopDown;
        WrapContents = false;
        AutoSize = true;
        AutoSizeMode = AutoSizeMode.GrowAndShrink;
        Padding = new Padding(20);
        Margin = new Padding(0, 0, 0, 16);
        BackColor = ConnectorTheme.Surface;
        SetStyle(ControlStyles.UserPaint | ControlStyles.OptimizedDoubleBuffer | ControlStyles.ResizeRedraw, true);
    }

    protected override void OnPaint(PaintEventArgs e)
    {
        base.OnPaint(e);
        e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
        using var pen = new Pen(ConnectorTheme.Border);
        using var outline = new GraphicsPath();
        var diameter = 12;
        outline.AddArc(0, 0, diameter, diameter, 180, 90);
        outline.AddArc(Width - diameter - 1, 0, diameter, diameter, 270, 90);
        outline.AddArc(Width - diameter - 1, Height - diameter - 1, diameter, diameter, 0, 90);
        outline.AddArc(0, Height - diameter - 1, diameter, diameter, 90, 90);
        outline.CloseFigure();
        e.Graphics.DrawPath(pen, outline);
    }
}

// A single native scroll column reflows cards and long copy at narrow widths / high DPI.
internal sealed class ConnectorPage : FlowLayoutPanel
{
    private bool fitting;

    internal ConnectorPage()
    {
        Dock = DockStyle.Fill;
        FlowDirection = FlowDirection.TopDown;
        WrapContents = false;
        AutoScroll = true;
        Padding = new Padding(24, 20, 24, 24);
        BackColor = ConnectorTheme.Canvas;
    }

    protected override void OnLayout(LayoutEventArgs levent)
    {
        if (!fitting)
        {
            fitting = true;
            try { FitColumn(this, Math.Max(120, ClientSize.Width - Padding.Horizontal - SystemInformation.VerticalScrollBarWidth)); }
            finally { fitting = false; }
        }
        base.OnLayout(levent);
        FitScrollExtent();
    }

    // FlowLayoutPanel's scroll range stops short of the last child's margin and the bottom padding.
    // A new minimum set during layout only reaches the scrollbar on the next pass, so queue one.
    private void FitScrollExtent()
    {
        var bottom = 0;
        foreach (Control child in Controls)
            if (child.Visible) bottom = Math.Max(bottom, child.Bottom + child.Margin.Bottom);
        var extent = new Size(0, bottom - AutoScrollPosition.Y + Padding.Bottom);
        if (AutoScrollMinSize == extent) return;
        AutoScrollMinSize = extent;
        if (IsHandleCreated) BeginInvoke(PerformLayout);
    }

    private static void FitColumn(Control parent, int width)
    {
        foreach (Control child in parent.Controls)
        {
            var available = Math.Max(80, width - child.Margin.Horizontal);
            if (child is FlowLayoutPanel column && column.FlowDirection == FlowDirection.TopDown)
            {
                child.MinimumSize = new Size(available, 0);
                child.MaximumSize = new Size(available, 0);
                child.Width = available;
                FitColumn(child, Math.Max(80, available - child.Padding.Horizontal));
            }
            else if (child is FlowLayoutPanel row)
            {
                row.MaximumSize = new Size(available, 0);
                row.WrapContents = true;
                foreach (Control item in row.Controls)
                    if (item is Label { AutoSize: true }) item.MaximumSize = new Size(Math.Max(80, available - 48), 0);
            }
            else if (child is Label or CheckBox or Button)
            {
                child.MaximumSize = new Size(available, 0);
            }
            else if (child is TextBoxBase or ComboBox)
            {
                child.Width = available;
            }
            else if (child is PictureBox picture && picture.AccessibleName == "iPhone pairing code")
            {
                var edge = Math.Min(280, available);
                picture.Size = new Size(edge, edge);
                picture.Margin = new Padding((available - edge) / 2, 8, 0, 16);
            }
        }
    }
}
