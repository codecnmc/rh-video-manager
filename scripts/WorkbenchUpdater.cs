using System;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Security.Cryptography;
using System.Threading;
using System.Windows.Forms;

static class WorkbenchUpdater {
  static readonly string stage = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\');
  static readonly string root = Path.GetDirectoryName(stage);
  static readonly string exe = Path.Combine(root, "羊驼AI影视.exe");
  static readonly string live = Path.Combine(root, "resources");
  static readonly string fresh = Path.Combine(stage, "new", "resources");
  static readonly string backup = Path.Combine(stage, "old");
  const string archive = "app.asar", tree = "app.asar.unpacked";
  static string phase = "连接工作台";

  static void Extract(string digest, bool full) {
    phase = "校验更新包";
    using (var file = File.OpenRead(Path.Combine(stage, "update.zip")))
    using (var sha = SHA256.Create()) {
      if (!String.Equals(BitConverter.ToString(sha.ComputeHash(file)).Replace("-", ""), digest, StringComparison.OrdinalIgnoreCase))
        throw new InvalidDataException("SHA-256 不匹配");
      file.Position = 0;
      phase = "解压更新包";
      using (var zip = new ZipArchive(file, ZipArchiveMode.Read)) {
        long remaining = 6L * 1024 * 1024 * 1024;
        foreach (var entry in zip.Entries) {
          string name = entry.FullName.Replace(Path.DirectorySeparatorChar, '/');
          if (full) {
            if (!name.StartsWith("win-unpacked/", StringComparison.Ordinal)) throw new InvalidDataException(name);
            name = name.Substring("win-unpacked/".Length);
            if (name == "") continue;
            if (name.StartsWith(".") || name.StartsWith("/") || name.Split('/')[0].Equals("update-cache", StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException(name);
          }
          remaining -= entry.Length;
          if (remaining < 0) throw new InvalidDataException("解压大小超限");
          if (name == "resources/") continue;
          if (!full && name != "resources/app.asar" && !name.StartsWith("resources/app.asar.unpacked/", StringComparison.Ordinal)) throw new InvalidDataException(name);
          foreach (var part in name.Split('/')) {
            if (part.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0 || part.EndsWith(".") || part.EndsWith(" ")) throw new InvalidDataException(name);
          }
          if (name.EndsWith("/")) continue;
          var target = Path.Combine(stage, "new", name);
          Directory.CreateDirectory(Path.GetDirectoryName(target));
          entry.ExtractToFile(target);
        }
      }
    }
    if (!File.Exists(Path.Combine(fresh, tree, "out/main/index.js")) || new FileInfo(Path.Combine(fresh, archive)).Length == 0) throw new InvalidDataException("缺少程序文件");
    if (full) {
      foreach (var file in new[] { "羊驼AI影视.exe", "icudtl.dat", "locales/zh-CN.pak", "resources/update-base.txt", "resources/media-engine/win32-x64/ffmpeg.exe" })
        if (new FileInfo(Path.Combine(stage, "new", file)).Length == 0) throw new InvalidDataException(file);
    }
  }
  static void Move(string from, string to, string name) {
    for (int i = 0; ; i++) {
      try {
        if (Directory.Exists(Path.Combine(from,name))) Directory.Move(Path.Combine(from,name), Path.Combine(to,name));
        else File.Move(Path.Combine(from,name), Path.Combine(to,name));
        return;
      } catch (IOException) { if (i >= 40) throw; }
        catch (UnauthorizedAccessException) { if (i >= 40) throw; }
      Thread.Sleep(250);
    }
  }
  // 仅替换包里提供的条目。完整包保留旧目录备份，用户自行添加的文件仍可找回。
  static void Replace(string source, string destination, string name, System.Collections.Generic.Stack<Action> undo) {
    var old = Path.Combine(destination, name);
    if (File.Exists(old) || Directory.Exists(old)) {
      if ((File.GetAttributes(old) & FileAttributes.ReparsePoint) != 0) throw new IOException("无法替换链接目录 " + name);
      Move(destination, backup, name);
      undo.Push(() => Move(backup, destination, name));
    }
    Move(source, destination, name);
    undo.Push(() => Move(destination, source, name));
  }
  static void Launch() {
    Process.Start(new ProcessStartInfo(exe) { WorkingDirectory = root, UseShellExecute = false });
  }
  [STAThread] static void Main(string[] args) {
    bool restart = false;
    try {
      using (var parent = Process.GetProcessById(int.Parse(args[0]))) {
        if (!String.Equals(parent.MainModule.FileName, exe, StringComparison.OrdinalIgnoreCase)) throw new InvalidOperationException("工作台路径不匹配");
        var handle = parent.Handle;
        File.WriteAllText(Path.Combine(stage,"ready"), "1");
        parent.WaitForExit();
      }
      if (!File.Exists(Path.Combine(stage,"install"))) return;
      restart = true;
      bool full = args[2] == "full";
      Extract(args[1], full);
      phase = "替换程序文件";
      Directory.CreateDirectory(backup);
      // 按已完成的步骤反向恢复程序文件。
      var undo = new System.Collections.Generic.Stack<Action>();
      try {
        if (full) {
          string source = Path.Combine(stage, "new");
          foreach (var entry in Directory.GetFileSystemEntries(source))
            Replace(source, root, Path.GetFileName(entry), undo);
        } else {
          Replace(fresh, live, tree, undo);
          Replace(fresh, live, archive, undo);
        }
        phase = "启动新版本";
        Launch();
        restart = false;
      } catch {
        restart = false;
        var failed = phase;
        phase = "恢复旧版（备份在 old 目录）";
        while (undo.Count > 0) undo.Pop()();
        phase = failed;
        restart = true;
        throw;
      }
      try { File.Delete(Path.Combine(stage,"update.zip")); if (!full) Directory.Delete(backup,true); } catch (IOException) {} catch (UnauthorizedAccessException) {}
    } catch (Exception e) {
      try { File.WriteAllText(Path.Combine(stage,"update.log"), phase + Environment.NewLine + e); } catch {}
      MessageBox.Show(phase + "失败。" + e.Message + Environment.NewLine + stage, "羊驼AI影视更新失败");
      if (restart) try { Launch(); } catch (Exception err) { MessageBox.Show(err.Message); }
    }
  }
}
