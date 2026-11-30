/**
 * EMCP_DiagRelay.c - Game side of wb_diag.
 *
 * NET API handlers run in the Workbench script VM, where the game's DiagMenu entries
 * (SCR_DebugMenuID...) are not registered: DiagMenu.SetValue there is silently dropped.
 * The handler EMCP_WB_Diag writes a request file; this relay, running in the game VM
 * during Play, applies it and writes the result back.
 *
 * Files: $profile:emcp_diag/<key>.req / .res, key = hash of the -gproj CLI param, so
 * several Workbenches (one per project) never read each other's requests.
 * Request line: "seq action engine range id value"  (action: get|set|toggle)
 * Result line:  "seq value"
 */
class EMCP_DiagRelayUtil
{
	static string Key()
	{
		string gproj;
		System.GetCLIParam("gproj", gproj);
		if (gproj == "")
			return "default";
		return gproj.Hash().ToString();
	}

	static string Dir()
	{
		return "$profile:emcp_diag";
	}
}

modded class ArmaReforgerScripted
{
	protected float m_fEmcpDiagAcc;

	override void OnUpdate(BaseWorld world, float timeslice)
	{
		super.OnUpdate(world, timeslice);

		m_fEmcpDiagAcc += timeslice;
		if (m_fEmcpDiagAcc < 0.2)
			return;
		m_fEmcpDiagAcc = 0;

		string req = EMCP_DiagRelayUtil.Dir() + "/" + EMCP_DiagRelayUtil.Key() + ".req";
		if (!FileIO.FileExists(req))
			return;

		FileHandle f = FileIO.OpenFile(req, FileMode.READ);
		if (!f)
			return;
		string line;
		f.ReadLine(line);
		f.Close();
		FileIO.DeleteFile(req);

		array<string> p = {};
		line.Split(" ", p, true);
		if (p.Count() < 6)
			return;

		string action = p[1];
		bool engine = p[2] == "1";
		bool range = p[3] == "1";
		int id = p[4].ToInt();
		float v = p[5].ToFloat();
		// Resolve the name here: the game VM's enum is the authoritative one.
		if (p.Count() >= 8)
		{
			typename t = p[6].ToType();
			if (t)
			{
				int gid = typename.StringToEnum(t, p[7]);
				if (gid >= 0)
					id = gid;
			}
		}
		Print("[EMCP] diag relay " + action + " " + p[6] + "." + p[7] + " id " + id + " v " + v, LogLevel.NORMAL);

		if (action == "toggle")
		{
			if (EmcpDiagRead(engine, range, id) != 0)
				v = 0;
			else
				v = 1;
			action = "set";
		}
		if (action == "set")
			EmcpDiagWrite(engine, range, id, v);

		FileHandle o = FileIO.OpenFile(EMCP_DiagRelayUtil.Dir() + "/" + EMCP_DiagRelayUtil.Key() + ".res", FileMode.WRITE);
		if (o)
		{
			o.WriteLine(p[0] + " " + EmcpDiagRead(engine, range, id).ToString());
			o.Close();
		}
	}

	protected float EmcpDiagRead(bool engine, bool range, int id)
	{
		if (engine)
		{
			if (range)
				return DiagMenu.GetEngineRangeValue(id);
			return DiagMenu.GetEngineValue(id);
		}
		if (range)
			return DiagMenu.GetRangeValue(id);
		return DiagMenu.GetValue(id);
	}

	protected void EmcpDiagWrite(bool engine, bool range, int id, float v)
	{
		if (engine)
		{
			if (range)
				DiagMenu.SetEngineRangeValue(id, v);
			else
				DiagMenu.SetEngineValue(id, v);
			return;
		}
		if (range)
			DiagMenu.SetRangeValue(id, v);
		else
			DiagMenu.SetValue(id, v);
	}
}
