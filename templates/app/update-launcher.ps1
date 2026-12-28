# 由 updater.cjs 写入路径、进程号和主题。启动器在应用退出后继续显示。
function Write-Log($msg) {
  Add-Content -LiteralPath $log -Value ("[" + (Get-Date -Format o) + "] " + $msg) -Encoding UTF8
}
function Refresh-Window {
  $window.Dispatcher.Invoke([action]{}, [Windows.Threading.DispatcherPriority]::Background)
}
function Wait-Step {
  Refresh-Window
  Start-Sleep -Milliseconds 100
}
$ready = "$PSCommandPath.ready"
$go = "$PSCommandPath.go"
$committed = $false
try {
  Write-Log "启动更新窗口"
  # 在创建任何子进程前释放隐藏控制台，防止新版 Electron 附着到启动器。
  Add-Type -Name ConsoleHost -Namespace DshUpdate -MemberDefinition @"
    [System.Runtime.InteropServices.DllImport("kernel32.dll")]
    public static extern bool FreeConsole();
    [System.Runtime.InteropServices.DllImport("kernel32.dll")]
    public static extern System.IntPtr GetConsoleWindow();
"@
  [void][DshUpdate.ConsoleHost]::FreeConsole()
  if ([DshUpdate.ConsoleHost]::GetConsoleWindow() -ne [IntPtr]::Zero) {
    throw "无法断开更新控制台，请手动安装。"
  }
  Add-Type -AssemblyName PresentationFramework
  $bg, $fg, $muted, $track, $edge = '#FFFFFF', '#0F1115', '#606570', '#E9EBEF', '#DFE1E5'
  if ($dark) { $bg, $fg, $muted, $track, $edge = '#232324', '#F9FAFB', '#BCC0C7', '#414145', '#424245' }
  $window = [Windows.Markup.XamlReader]::Parse(@"
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
 Title="DeepSeek Harness 更新" Width="380" SizeToContent="Height" WindowStartupLocation="CenterScreen"
 WindowStyle="None" ResizeMode="NoResize" AllowsTransparency="True" Background="Transparent"
 FontFamily="Segoe UI, Microsoft YaHei" FontSize="14" Foreground="$fg">
 <Border CornerRadius="24" BorderBrush="$edge" BorderThickness="1" Background="$bg" Padding="23,21,23,23">
  <StackPanel>
   <TextBlock Name="Heading" FontSize="16" FontWeight="Medium" Text="正在安装更新" LineHeight="28"/>
   <TextBlock Name="Detail" Margin="0,12,0,20" Foreground="$muted" TextWrapping="Wrap" LineHeight="22" Text="正在等待 DeepSeek Harness 退出…"/>
   <ProgressBar Name="Bar" Height="6" BorderThickness="0" Background="$track" Foreground="$fg" IsIndeterminate="True"/>
   <Button Name="Done" Visibility="Collapsed" Height="44" Content="关闭" Foreground="$bg" Cursor="Hand">
    <Button.Template><ControlTemplate TargetType="Button">
     <Border CornerRadius="12" Background="$fg"><ContentPresenter HorizontalAlignment="Center" VerticalAlignment="Center"/></Border>
    </ControlTemplate></Button.Template>
   </Button>
  </StackPanel>
 </Border>
</Window>
"@)
  $heading = $window.FindName('Heading')
  $detail = $window.FindName('Detail')
  $bar = $window.FindName('Bar')
  $done = $window.FindName('Done')
  $window.Add_MouseLeftButtonDown({ if ($_.LeftButton -eq 'Pressed') { $window.DragMove() } })
  $window.Add_Closing({ if ($bar.IsVisible) { $_.Cancel = $true } })
  $window.Show()
  Refresh-Window
  if (!$window.IsVisible) { throw "更新窗口无法显示" }
  Write-Log "等待应用退出 (PID=$waitPid)"
  [IO.File]::WriteAllText($ready, 'ready')
  for ($i = 0; $i -lt 200; $i++) {
    if (Test-Path -LiteralPath $go) { $committed = $true; break }
    Wait-Step
  }
  if (!$committed) { throw "主应用未确认更新" }
  for ($i = 0; $i -lt 60; $i++) {
    $alive = @(Get-Process -Id $waitPid -ErrorAction SilentlyContinue).Count -gt 0
    $exeRunning = @(Get-Process -Name ([IO.Path]::GetFileNameWithoutExtension($exe)) -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $exe }).Count -gt 0
    if (!$alive -and !$exeRunning) { break }
    1..5 | ForEach-Object { Wait-Step }
  }
  if ($alive -or $exeRunning) { throw "应用仍在运行，已中止更新。" }
  $detail.Text = '正在替换应用文件，完成后将自动重启。'
  Refresh-Window
  Write-Log "开始静默安装"
  $proc = Start-Process -FilePath $installer -ArgumentList "/S /D=$installDir" -PassThru
  # 保持进程句柄，确保 Windows PowerShell 5.1 可读取退出码。
  $null = $proc.Handle
  while (!$proc.HasExited) { Wait-Step }
  Write-Log "安装退出码 $($proc.ExitCode)"
  if ($proc.ExitCode -ne 0) { throw "安装失败（退出码 $($proc.ExitCode)）。请检查安装目录或插件源后重试。" }
  $heading.Text = '正在重启'
  $detail.Text = '更新已安装，正在打开 DeepSeek Harness…'
  Refresh-Window
  Write-Log "启动新版本"
  $newApp = Start-Process -FilePath $exe -WorkingDirectory $installDir -PassThru
  for ($i = 0; $i -lt 300; $i++) {
    Wait-Step
    $newApp.Refresh()
    if ($newApp.HasExited) { throw "新版本已退出，请手动打开 DeepSeek Harness。" }
    if ($newApp.MainWindowHandle -ne 0) { break }
  }
  if ($newApp.MainWindowHandle -eq 0) { throw "未检测到新窗口，请检查系统托盘。" }
  Remove-Item -LiteralPath $installer -Force -ErrorAction SilentlyContinue
  Write-Log "新版本已启动"
} catch {
  $reason = $_.Exception.Message
  Write-Log "更新失败: $reason"
  if ($committed) {
    $heading.Text = '更新未完成'
    $detail.Text = $reason
    $bar.Visibility = 'Collapsed'
    $done.Visibility = 'Visible'
    $done.Add_Click({ $window.Close() })
    while ($window.IsVisible) { Wait-Step }
  } else {
    [IO.File]::WriteAllText("$PSCommandPath.error", $reason)
  }
  exit 1
} finally {
  if ($window -and $bar) { $bar.Visibility = 'Collapsed'; $window.Close() }
  Remove-Item -LiteralPath $ready,$go,"$PSCommandPath.js",$PSCommandPath -Force -ErrorAction SilentlyContinue
}
