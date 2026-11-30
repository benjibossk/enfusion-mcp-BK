/**
 * EMCP_WB_Diag.c - Read/write DiagMenu values (debug overlays) through the NET API.
 *
 * Lets Claude switch a debug draw on in Play mode, then take wb_game_screenshot.
 * Ids are resolved by enum name: enumType = SCR_DebugMenuID (script menus),
 * EDiagMenuGame / EDiagMenu (engine menus, use engine=true).
 * action: get | set | toggle
 */

class EMCP_WB_DiagRequest : JsonApiStruct
{
	string action;
	string enumType;
	string name;
	int id;
	string value; // string: a JSON integer does not load into a float field
	bool engine;
	bool range;
	int seq;

	void EMCP_WB_DiagRequest()
	{
		RegV("seq");
		RegV("action");
		RegV("enumType");
		RegV("name");
		RegV("id");
		RegV("value");
		RegV("engine");
		RegV("range");
	}
}

class EMCP_WB_DiagResponse : JsonApiStruct
{
	string status;
	string message;
	int id;
	bool done;
	float value;

	void EMCP_WB_DiagResponse()
	{
		RegV("status");
		RegV("message");
		RegV("id");
		RegV("value");
		RegV("done");
	}
}

class EMCP_WB_Diag : NetApiHandler
{
	override JsonApiStruct GetRequest()
	{
		return new EMCP_WB_DiagRequest();
	}

	protected float Read(EMCP_WB_DiagRequest req, int id)
	{
		if (req.engine)
		{
			if (req.range)
				return DiagMenu.GetEngineRangeValue(id);
			return DiagMenu.GetEngineValue(id);
		}
		if (req.range)
			return DiagMenu.GetRangeValue(id);
		return DiagMenu.GetValue(id);
	}

	protected void Write(EMCP_WB_DiagRequest req, int id, float v)
	{
		if (req.engine)
		{
			if (req.range)
				DiagMenu.SetEngineRangeValue(id, v);
			else
				DiagMenu.SetEngineValue(id, v);
			return;
		}
		if (req.range)
			DiagMenu.SetRangeValue(id, v);
		else
			DiagMenu.SetValue(id, v);
	}

	override JsonApiStruct GetResponse(JsonApiStruct request)
	{
		EMCP_WB_DiagRequest req = EMCP_WB_DiagRequest.Cast(request);
		EMCP_WB_DiagResponse resp = new EMCP_WB_DiagResponse();

		int id = req.id;
		if (req.name != "")
		{
			string et = req.enumType;
			if (et == "")
				et = "SCR_DebugMenuID";
			typename t = et.ToType();
			if (!t)
			{
				resp.status = "error";
				resp.message = "Unknown enum type: " + et;
				return resp;
			}
			id = typename.StringToEnum(t, req.name);
			if (id == -1)
			{
				resp.status = "error";
				resp.message = "No entry '" + req.name + "' in " + et;
				return resp;
			}
		}
		resp.id = id;

		// DiagMenu entries live in the game VM, not here: relay through files (EMCP_DiagRelay.c, game side).
		string dir = "$profile:emcp_diag";
		string key = EMCP_WB_DiagKey();
		if (req.action == "poll")
		{
			string res = dir + "/" + key + ".res";
			resp.status = "ok";
			resp.done = false;
			if (FileIO.FileExists(res))
			{
				FileHandle f = FileIO.OpenFile(res, FileMode.READ);
				string line;
				if (f)
				{
					f.ReadLine(line);
					f.Close();
				}
				array<string> p = {};
				line.Split(" ", p, true);
				if (p.Count() >= 2 && p[0].ToInt() == req.seq)
				{
					FileIO.DeleteFile(res);
					resp.done = true;
					resp.value = p[1].ToFloat();
				}
			}
			resp.message = "poll id " + id + " done=" + resp.done + " value=" + resp.value;
			return resp;
		}

		FileIO.MakeDirectory(dir);
		FileIO.DeleteFile(dir + "/" + key + ".res");
		FileHandle o = FileIO.OpenFile(dir + "/" + key + ".req", FileMode.WRITE);
		if (!o)
		{
			resp.status = "error";
			resp.message = "Cannot write " + dir + "/" + key + ".req";
			return resp;
		}
		string eng = "0";
		if (req.engine)
			eng = "1";
		string rng = "0";
		if (req.range)
			rng = "1";
		o.WriteLine(req.seq.ToString() + " " + req.action + " " + eng + " " + rng + " " + id.ToString() + " " + req.value + " " + req.enumType + " " + req.name);
		o.Close();
		resp.status = "queued";
		resp.message = "queued " + req.action + " id " + id;
		return resp;
	}
}

//! Same key as the game-side relay: hash of -gproj, one per Workbench.
string EMCP_WB_DiagKey()
{
	string gproj;
	System.GetCLIParam("gproj", gproj);
	if (gproj == "")
		return "default";
	return gproj.Hash().ToString();
}
