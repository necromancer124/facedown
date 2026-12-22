// The Windows window: one PowerShell script (WPF) for typing a value and for
// approving something. WPF draws sharp text at any screen scaling and sizes
// itself to its text, so nothing the user approves is ever cut off.
//
// All text comes in through environment variables and is set as plain text,
// never as markup or script, so a key description can't inject anything.
// It answers on stdout: OK:<base64>, YES, ALWAYS, CANCEL or TIMEOUT.
//
// Keep it under 12,000 characters: it is passed on a command line, encoded,
// and Windows allows 32,767 there.

export const WINDOW_SCRIPT = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Add-Type -AssemblyName PresentationFramework, PresentationCore, WindowsBase

$ask = $env:FACEDOWN_WINDOW_MODE -eq 'password'

# Colors (from theme.js): light or dark like the user's apps, or the system's own in high contrast.
$dark = $false
try { $dark = (Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize').AppsUseLightTheme -eq 0 } catch {}
$both = $env:FACEDOWN_WINDOW_COLORS | ConvertFrom-Json
$c = @{}
foreach ($p in $(if ($dark) { $both.dark } else { $both.light }).PSObject.Properties) { $c[$p.Name] = $p.Value }
if ([System.Windows.SystemParameters]::HighContrast) {
  $s = [System.Windows.SystemColors]
  $c = @{ Back = $s::WindowColor; Inset = $s::WindowColor; Line = $s::WindowTextColor; Edge = $s::WindowTextColor; Text = $s::WindowTextColor; Soft = $s::WindowTextColor; Accent = $s::HighlightColor; Main = $s::HighlightColor; OnMain = $s::HighlightTextColor; Hover = $s::WindowColor }
}

$xaml = @'
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation" xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
  Title="facedown" WindowStyle="None" AllowsTransparency="True" Background="Transparent" ResizeMode="NoResize"
  SizeToContent="WidthAndHeight" WindowStartupLocation="CenterScreen" Topmost="True" UseLayoutRounding="True">
<Grid x:Name="Root" Width="508" TextOptions.TextFormattingMode="Display" TextElement.FontFamily="Segoe UI Variable Text, Segoe UI" TextElement.FontSize="14">
  <Grid.Resources>
    <SolidColorBrush x:Key="Back" Color="@Back"/><SolidColorBrush x:Key="Inset" Color="@Inset"/>
    <SolidColorBrush x:Key="Line" Color="@Line"/><SolidColorBrush x:Key="Edge" Color="@Edge"/>
    <SolidColorBrush x:Key="Text" Color="@Text"/><SolidColorBrush x:Key="Soft" Color="@Soft"/>
    <SolidColorBrush x:Key="Accent" Color="@Accent"/><SolidColorBrush x:Key="Main" Color="@Main"/>
    <SolidColorBrush x:Key="OnMain" Color="@OnMain"/><SolidColorBrush x:Key="Hover" Color="@Hover"/>
    <ControlTemplate x:Key="ButtonLook" TargetType="Button">
      <Border x:Name="Ring" CornerRadius="11" BorderThickness="2" BorderBrush="Transparent" Padding="1">
        <Border x:Name="Face" CornerRadius="8" Background="{TemplateBinding Background}" BorderBrush="{TemplateBinding BorderBrush}" BorderThickness="1" Padding="18,0">
          <ContentPresenter HorizontalAlignment="Center" VerticalAlignment="Center" RecognizesAccessKey="False"/>
        </Border>
      </Border>
      <ControlTemplate.Triggers>
        <Trigger Property="IsKeyboardFocused" Value="True"><Setter TargetName="Ring" Property="BorderBrush" Value="{StaticResource Accent}"/></Trigger>
        <MultiTrigger>
          <MultiTrigger.Conditions><Condition Property="IsMouseOver" Value="True"/><Condition Property="Tag" Value="quiet"/></MultiTrigger.Conditions>
          <Setter TargetName="Face" Property="Background" Value="{StaticResource Hover}"/>
        </MultiTrigger>
        <MultiTrigger>
          <MultiTrigger.Conditions><Condition Property="IsMouseOver" Value="True"/><Condition Property="Tag" Value="main"/></MultiTrigger.Conditions>
          <Setter TargetName="Face" Property="Opacity" Value="0.88"/>
        </MultiTrigger>
      </ControlTemplate.Triggers>
    </ControlTemplate>
  </Grid.Resources>
  <Border Margin="24" CornerRadius="16" Background="{StaticResource Back}">
    <Border.Effect><DropShadowEffect BlurRadius="24" ShadowDepth="4" Direction="270" Opacity="0.35"/></Border.Effect>
  </Border>
  <Border x:Name="Card" Margin="24" CornerRadius="16" Background="{StaticResource Back}" BorderBrush="{StaticResource Line}" BorderThickness="1" Padding="24,18,24,20">
    <StackPanel>
      <TextBlock Text="facedown" FontSize="12" Foreground="{StaticResource Soft}"/>
      <TextBlock x:Name="Heading" Margin="0,12,0,0" FontSize="18" FontWeight="SemiBold" TextWrapping="Wrap" Foreground="{StaticResource Text}"/>
      <ScrollViewer x:Name="Middle" VerticalScrollBarVisibility="Auto" Focusable="False">
        <StackPanel>
          <StackPanel x:Name="Items" Margin="0,14,0,0"/>
          <TextBlock x:Name="Details" Margin="0,8,0,0" LineHeight="21" TextWrapping="Wrap" Foreground="{StaticResource Soft}"/>
        </StackPanel>
      </ScrollViewer>
      <Border x:Name="Field" Margin="0,16,0,0" Height="42" CornerRadius="10" Background="{StaticResource Inset}" BorderBrush="{StaticResource Edge}" BorderThickness="1">
        <PasswordBox x:Name="Value" Margin="11,0" VerticalContentAlignment="Center" FontSize="15" Background="Transparent" BorderThickness="0" Foreground="{StaticResource Text}" CaretBrush="{StaticResource Text}" SelectionBrush="{StaticResource Accent}"/>
      </Border>
      <TextBlock x:Name="Note" Margin="0,9,0,0" FontSize="12" TextWrapping="Wrap" Foreground="{StaticResource Soft}"/>
      <StackPanel Orientation="Horizontal" HorizontalAlignment="Right" Margin="0,18,-3,-3">
        <Button x:Name="Cancel" Tag="quiet" Content="Cancel" Height="42" MinWidth="96" Margin="0,0,4,0" IsCancel="True" Template="{StaticResource ButtonLook}" Background="Transparent" BorderBrush="{StaticResource Edge}" Foreground="{StaticResource Text}"/>
        <Button x:Name="Always" Tag="quiet" Height="42" MinWidth="96" Margin="0,0,4,0" Template="{StaticResource ButtonLook}" Background="Transparent" BorderBrush="{StaticResource Edge}" Foreground="{StaticResource Text}"/>
        <Button x:Name="Ok" Tag="main" Height="42" MinWidth="96" Template="{StaticResource ButtonLook}" Background="{StaticResource Main}" BorderBrush="{StaticResource Main}" Foreground="{StaticResource OnMain}" FontWeight="SemiBold"/>
      </StackPanel>
    </StackPanel>
  </Border>
</Grid>
</Window>
'@
foreach ($k in ($c.Keys | Sort-Object Length -Descending)) { $xaml = $xaml.Replace('"@' + $k + '"', '"' + $c[$k] + '"') }
$win = [System.Windows.Markup.XamlReader]::Parse($xaml)
$ui = @{}
foreach ($n in 'Root', 'Card', 'Heading', 'Middle', 'Items', 'Details', 'Field', 'Value', 'Note', 'Cancel', 'Always', 'Ok') { $ui[$n] = $win.FindName($n) }
$brush = { param($key) $ui.Root.Resources[$key] }

$ui.Heading.Text = $env:FACEDOWN_WINDOW_TITLE
$ui.Details.Text = $env:FACEDOWN_WINDOW_DETAILS
$ui.Note.Text = $env:FACEDOWN_WINDOW_NOTE
$ui.Ok.Content = $env:FACEDOWN_WINDOW_OK
$ui.Always.Content = $env:FACEDOWN_WINDOW_ALWAYS
if (-not $ui.Always.Content) { $ui.Always.Visibility = 'Collapsed' }
foreach ($n in 'Details', 'Note') { if (-not $ui[$n].Text) { $ui[$n].Visibility = 'Collapsed' } }

# What is being approved (sites, commands): each in its own box, apart from our words.
$list = $env:FACEDOWN_WINDOW_ITEMS | ConvertFrom-Json
if ($list) {
  foreach ($item in $list) {
    $text = New-Object System.Windows.Controls.TextBlock
    $text.Text = $item; $text.TextWrapping = 'Wrap'; $text.FontSize = 13
    $text.FontFamily = 'Cascadia Mono, Consolas'; $text.Foreground = & $brush 'Text'
    $box = New-Object System.Windows.Controls.Border
    $box.Child = $text; $box.CornerRadius = 8; $box.Padding = '12,9'; $box.Margin = '0,0,0,6'
    $box.Background = & $brush 'Inset'; $box.BorderBrush = & $brush 'Line'; $box.BorderThickness = 1
    [void]$ui.Items.Children.Add($box)
  }
} else { $ui.Items.Visibility = 'Collapsed' }

# A very long list scrolls instead of growing past the screen.
$ui.Middle.MaxHeight = [Math]::Max(120, [System.Windows.SystemParameters]::WorkArea.Height - 340)

if ($ask) {
  $first = $ui.Value
  $ui.Ok.IsDefault = $true
  [System.Windows.Automation.AutomationProperties]::SetName($ui.Value, $ui.Heading.Text)
  $ui.Value.Add_GotKeyboardFocus({ $ui.Field.BorderBrush = & $brush 'Accent' })
  $ui.Value.Add_LostKeyboardFocus({ $ui.Field.BorderBrush = & $brush 'Edge' })
} else {
  # Enter and Escape both mean Cancel: approving takes a deliberate click.
  $first = $ui.Cancel
  $ui.Cancel.IsDefault = $true
  $ui.Field.Visibility = 'Collapsed'
}

$script:answer = 'CANCEL'
$ui.Ok.Add_Click({ $script:answer = 'OK'; $win.Close() })
$ui.Always.Add_Click({ $script:answer = 'ALWAYS'; $win.Close() })
$ui.Card.Add_MouseLeftButtonDown({ $win.DragMove() })
$seconds = [int]$env:FACEDOWN_PROMPT_TIMEOUT
if ($seconds -gt 0) {
  $timer = New-Object System.Windows.Threading.DispatcherTimer
  $timer.Interval = [TimeSpan]::FromSeconds($seconds)
  $timer.Add_Tick({ $timer.Stop(); $script:answer = 'TIMEOUT'; $win.Close() })
  $timer.Start()
}
$win.Add_ContentRendered({ [void]$win.Activate(); [void]$first.Focus() })

[void]$win.ShowDialog()
if ($script:answer -ne 'OK') { [Console]::Out.Write($script:answer) }
elseif ($ask) { [Console]::Out.Write('OK:' + [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($ui.Value.Password))) }
else { [Console]::Out.Write('YES') }
`;
