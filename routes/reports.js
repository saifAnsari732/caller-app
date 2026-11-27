const express = require('express');
const router = express.Router();
const User = require('../models/User');
const Lead = require('../models/Lead');
const Call = require('../models/Call');
const Followup = require('../models/Followup');
const { authenticateToken } = require('../middleware/auth');
const { getOrInitSettings } = require('../services/distributor');
const mongoose = require('mongoose');

function jsonToCsv(items, fields) {
  const header = fields.join(',');
  const replacer = (key, value) => (value === null || value === undefined) ? '' : value;
  const csv = [
    header,
    ...items.map(row => fields.map(fieldName => JSON.stringify(row[fieldName] ?? '', replacer)).join(','))
  ].join('\r\n');
  return csv;
}

const INTERESTED_STATUSES = [
  'Interested', 'Qualified', 'Demo Scheduled', 'Demo/Meeting Scheduled',
  'Distributor Interested', 'Trader Interested', 'DSS Interested', 'RSS Interested', 'SS Interested',
  'Payment Pending'
];
const FOLLOWUP_STATUSES = ['Follow Up', 'Follow-up Required', 'Follow-up', 'Callback', 'Callback Scheduled'];
const CLOSED_STATUSES = ['Closed', 'Converted'];
const FRESH_STATUSES = ['New', 'Fresh Lead', 'Fresh Inquiry', 'Assigned'];
const NOT_CONNECTED_CALL_STATUSES = ['Not Connected', 'Call Not Connected', 'Wrong Number', 'Rejected', 'Busy', 'Switched off', 'No answer', 'Invalid Lead', 'Lost'];
const NOT_CONNECTED_CALL_DISPOSITIONS = ['No answer', 'Switched off', 'Busy', 'Not Connected', 'Wrong Number'];

function resolveStatusGroup(status) {
  const s = String(status || '').trim();
  if (!s) return null;
  if (s === 'Interested') return INTERESTED_STATUSES;
  if (s === 'Follow Up') return FOLLOWUP_STATUSES;
  if (s === 'Closed') return CLOSED_STATUSES;
  if (s === 'Fresh' || s === 'New') return FRESH_STATUSES;
  return [s];
}

function getEffectiveLeadDate(lead) {
  if (lead?.createdAt) return new Date(lead.createdAt);
  if (lead?.created_at) return new Date(lead.created_at);
  if (lead?.assigned_at) return new Date(lead.assigned_at);
  if (lead?._id && typeof lead._id.getTimestamp === 'function') return lead._id.getTimestamp();
  return null;
}

function parseDateRange(startDate, endDate) {
  if (!startDate && !endDate) return null;
  const range = {};
  if (startDate) {
    const localStart = new Date(startDate);
    localStart.setHours(0, 0, 0, 0);
    const utcStart = new Date(startDate);
    utcStart.setUTCHours(0, 0, 0, 0);
    range.$gte = new Date(Math.min(localStart.getTime(), utcStart.getTime()));
  }
  if (endDate) {
    const localEnd = new Date(endDate);
    localEnd.setHours(23, 59, 59, 999);
    const utcEnd = new Date(endDate);
    utcEnd.setUTCHours(23, 59, 59, 999);
    range.$lte = new Date(Math.max(localEnd.getTime(), utcEnd.getTime()));
  }
  return range;
}

function buildLeadDateOrCondition(startDate, endDate) {
  const range = parseDateRange(startDate, endDate);
  if (!range) return null;
  return {
    $or: [
      { createdAt: range },
      { created_at: range },
      { assigned_at: range }
    ]
  };
}

function combineMongoFilters(parts) {
  const valid = parts.filter(p => p && Object.keys(p).length > 0);
  if (valid.length === 0) return {};
  if (valid.length === 1) return valid[0];
  return { $and: valid };
}

async function resolveReportScope(reqUser) {
  const userObjId = new mongoose.Types.ObjectId(reqUser.id);
  if (reqUser.role === 'telecaller') {
    const selfDoc = await User.findById(reqUser.id)
      .select('_id name employee_id mobile team shift_status daily_call_target role')
      .lean();
    return {
      leadScope: { assigned_to: userObjId },
      callerIds: [userObjId],
      callersList: selfDoc ? [selfDoc] : []
    };
  }

  if (reqUser.role === 'team_leader' || reqUser.role === 'manager') {
    const tlDoc = await User.findById(reqUser.id).select('_id name employee_id mobile team shift_status daily_call_target role').lean();
    const teamTelecallers = await User.find({
      $or: [
        { team_leader_id: reqUser.id },
        ...(tlDoc?.team ? [{ team: tlDoc.team, role: 'telecaller' }] : [])
      ]
    })
      .select('_id name employee_id mobile team shift_status daily_call_target role')
      .lean();
    const allIds = [userObjId, ...teamTelecallers.map(t => t._id)];
    return {
      leadScope: {
        $or: [
          { assigned_team_leader: userObjId },
          { assigned_to: { $in: allIds } }
        ]
      },
      callerIds: allIds,
      callersList: teamTelecallers.length > 0 ? teamTelecallers : (tlDoc ? [tlDoc] : [])
    };
  }

  const allTelecallers = await User.find({ role: 'telecaller' })
    .select('_id name employee_id mobile team shift_status daily_call_target role')
    .lean();
  return {
    leadScope: {},
    callerIds: null,
    callersList: allTelecallers
  };
}

function isCallNotConnected(call) {
  return NOT_CONNECTED_CALL_STATUSES.includes(call.status) || NOT_CONNECTED_CALL_DISPOSITIONS.includes(call.disposition);
}

async function gatherReportDataset({ reqUser, startDate, endDate, status }) {
  const { leadScope, callerIds, callersList } = await resolveReportScope(reqUser);
  const statusList = resolveStatusGroup(status);
  const leadDateOr = buildLeadDateOrCondition(startDate, endDate);

  const leadFilter = combineMongoFilters([
    leadScope,
    leadDateOr,
    statusList ? { status: { $in: statusList } } : null
  ]);

  const callDateRange = parseDateRange(startDate, endDate);
  const callMatchParts = [];
  if (callerIds) {
    callMatchParts.push({ $or: [{ caller: { $in: callerIds } }, { caller_id: { $in: callerIds } }] });
  }
  if (callDateRange) {
    callMatchParts.push({
      $or: [
        { start_time: callDateRange },
        { createdAt: callDateRange },
        { created_at: callDateRange }
      ]
    });
  }
  const callFilter = combineMongoFilters(callMatchParts);

  const [leads, calls] = await Promise.all([
    Lead.find(leadFilter)
      .populate('assigned_to', 'name mobile employee_id team')
      .sort({ assigned_at: -1, createdAt: -1 })
      .lean(),
    Call.find(callFilter)
      .populate('caller', 'name employee_id mobile team')
      .populate('lead', 'lead_id name mobile status')
      .sort({ start_time: -1, createdAt: -1, created_at: -1 })
      .lean()
  ]);

  // Hydrate any legacy seeded calls missing populated caller or lead references
  const missingLeadIds = new Set();
  const missingCallerIds = new Set();
  for (const c of calls) {
    if (!c.lead && c.lead_id) missingLeadIds.add(String(c.lead_id));
    if (!c.caller && c.caller_id) missingCallerIds.add(String(c.caller_id));
  }
  const [legacyLeads, legacyCallers] = await Promise.all([
    missingLeadIds.size > 0
      ? Lead.find({ _id: { $in: Array.from(missingLeadIds) } }).select('lead_id name mobile status').lean()
      : [],
    missingCallerIds.size > 0
      ? User.find({ _id: { $in: Array.from(missingCallerIds) } }).select('name employee_id mobile team').lean()
      : []
  ]);
  const legacyLeadMap = new Map(legacyLeads.map(l => [String(l._id), l]));
  const legacyCallerMap = new Map(legacyCallers.map(u => [String(u._id), u]));

  const hydratedCalls = calls.map(c => ({
    ...c,
    _callerDoc: c.caller || (c.caller_id ? legacyCallerMap.get(String(c.caller_id)) : null),
    _leadDoc: c.lead || (c.lead_id ? legacyLeadMap.get(String(c.lead_id)) : null),
    _callDate: c.start_time || c.createdAt || c.created_at || (c._id && typeof c._id.getTimestamp === 'function' ? c._id.getTimestamp() : null)
  }));

  const filteredCalls = statusList
    ? hydratedCalls.filter(c => {
        const lSt = c._leadDoc?.status;
        return statusList.includes(c.status) || statusList.includes(lSt);
      })
    : hydratedCalls;

  const conversionLeads = statusList
    ? leads
    : leads.filter(l => [...INTERESTED_STATUSES, ...CLOSED_STATUSES].includes(l.status));

  return {
    leads,
    calls: filteredCalls,
    callersList,
    conversionLeads
  };
}

// GET /api/reports/templates — Get WhatsApp/SMS/Email communication templates for Mobile & Web
router.get('/templates', authenticateToken, async (req, res) => {
  try {
    const settings = await getOrInitSettings();
    res.json({ templates: settings.templates || [] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 1. Admin & Team Leader Dashboard Stats (RBAC: Admin has global visibility; Team Leader has team-scoped visibility)
router.get('/admin-dashboard', authenticateToken, async (req, res) => {
  try {
    if (req.user.role === 'telecaller') {
      return res.status(403).json({ error: 'Forbidden: Admin or Team Leader access required' });
    }

    let teamMemberIds = null;
    if (req.user.role === 'team_leader' || req.user.role === 'manager') {
      const tlDoc = await User.findById(req.user.id).select('team').lean();
      const teamTelecallers = await User.find({
        $or: [
          { team_leader_id: req.user.id },
          { team: tlDoc?.team, role: 'telecaller' }
        ]
      }).select('_id').lean();
      teamMemberIds = [new mongoose.Types.ObjectId(req.user.id), ...teamTelecallers.map(t => t._id)];
    }

    const { startDate, endDate } = req.query;
    const kpisPipeline = [];
    const dateRange = parseDateRange(startDate, endDate);
    if (dateRange) {
      kpisPipeline.push({
        $addFields: {
          effLeadDate: {
            $ifNull: [
              '$createdAt',
              { $ifNull: ['$created_at', { $ifNull: ['$assigned_at', { $toDate: '$_id' }] }] }
            ]
          }
        }
      });
    }

    const matchConditions = {};
    if (dateRange) {
      matchConditions.effLeadDate = dateRange;
    }
    if (teamMemberIds) {
      matchConditions.$or = [
        { assigned_to: { $in: teamMemberIds } },
        { assigned_team_leader: new mongoose.Types.ObjectId(req.user.id) }
      ];
    }
    if (Object.keys(matchConditions).length > 0) kpisPipeline.push({ $match: matchConditions });
    
    kpisPipeline.push({
      $group: {
        _id: null,
        totalLeads: { $sum: 1 },
        freshLeads: { $sum: { $cond: [{ $in: ['$status', ['Fresh Lead', 'New', 'Fresh Inquiry']] }, 1, 0] } },
        assignedLeads: { $sum: { $cond: [{ $ne: ['$assigned_to', null] }, 1, 0] } },
        interestedLeads: { $sum: { $cond: [{ $in: ['$status', ['Interested', 'DSS Interested', 'RSS Interested', 'SS Interested', 'Qualified', 'Demo Scheduled', 'Demo/Meeting Scheduled']] }, 1, 0] } },
        followUpLeads: { $sum: { $cond: [{ $in: ['$status', ['Follow Up', 'Follow-up Required', 'Follow-up']] }, 1, 0] } },
        callbackLeads: { $sum: { $cond: [{ $in: ['$status', ['Callback', 'Callback Scheduled']] }, 1, 0] } },
        closedLeads: { $sum: { $cond: [{ $in: ['$status', ['Closed', 'Converted']] }, 1, 0] } },
        notConnectedLeads: { $sum: { $cond: [{ $in: ['$status', ['Not Connected', 'Call Not Connected', 'No answer', 'Switched off', 'Busy']] }, 1, 0] } },
        distributorInterestedLeads: { $sum: { $cond: [{ $or: [{ $eq: ['$status', 'Distributor Interested'] }, { $eq: ['$business_type', 'Distributor'] }] }, 1, 0] } },
        traderInterestedLeads: { $sum: { $cond: [{ $or: [{ $eq: ['$status', 'Trader Interested'] }, { $in: ['$business_type', ['Trader', 'Retailer', 'Wholesaler']] }] }, 1, 0] } },
        assignedConvertedLeads: {
          $sum: {
            $cond: [
              {
                $and: [
                  { $ne: ['$assigned_to', null] },
                  { $in: ['$status', ['Closed', 'Converted', 'Distributor Interested', 'Trader Interested']] }
                ]
              },
              1,
              0
            ]
          }
        }
      }
    });

    const chartMatch = { role: 'telecaller', status: 'active' };
    if (teamMemberIds) {
      chartMatch._id = { $in: teamMemberIds };
    }
    const chartPipeline = [
      { $match: chartMatch },
      {
        $lookup: {
          from: 'leads',
          localField: '_id',
          foreignField: 'assigned_to',
          as: 'leads'
        }
      },
      {
        $project: {
          telecallerName: '$name',
          dailyCallTarget: { $ifNull: ['$daily_call_target', 50] },
          freshLeads: { $size: { $filter: { input: '$leads', as: 'l', cond: { $in: ['$$l.status', ['Assigned', 'New', 'Fresh Lead']] } } } },
          followUps: { $size: { $filter: { input: '$leads', as: 'l', cond: { $in: ['$$l.status', ['Follow Up', 'Follow-up Required', 'Callback']] } } } },
          interested: { $size: { $filter: { input: '$leads', as: 'l', cond: { $in: ['$$l.status', ['Interested', 'Distributor Interested', 'Trader Interested', 'DSS Interested', 'RSS Interested', 'SS Interested', 'Qualified']] } } } },
          notConnected: { $size: { $filter: { input: '$leads', as: 'l', cond: { $in: ['$$l.status', ['Not Connected', 'Call Not Connected']] } } } },
          closed: { $size: { $filter: { input: '$leads', as: 'l', cond: { $in: ['$$l.status', ['Closed', 'Converted']] } } } }
        }
      }
    ];

    const conversionPipeline = [];
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);

    if (startDate || endDate || teamMemberIds) {
      const addFieldsStage = {
        $addFields: {
          effDate: { $ifNull: ['$start_time', { $ifNull: ['$createdAt', '$created_at'] }] },
          effCaller: { $ifNull: ['$caller', '$caller_id'] }
        }
      };
      const matchStage = {};
      if (startDate || endDate) {
        matchStage.effDate = {};
        if (startDate) matchStage.effDate.$gte = new Date(startDate);
        if (endDate) {
          const end = new Date(endDate);
          end.setHours(23, 59, 59, 999);
          matchStage.effDate.$lte = end;
        }
      }
      if (teamMemberIds) {
        matchStage.effCaller = { $in: teamMemberIds };
      }
      conversionPipeline.push(addFieldsStage, { $match: matchStage });
    } else {
      conversionPipeline.push({
        $addFields: {
          effDate: { $ifNull: ['$start_time', { $ifNull: ['$createdAt', '$created_at'] }] }
        }
      });
    }

    conversionPipeline.push({
      $group: {
        _id: null,
        connectedCalls: {
          $sum: {
            $cond: [
              {
                $or: [
                  { $in: ['$status', ['Not Connected', 'Call Not Connected', 'Wrong Number', 'Rejected', 'Busy', 'Switched off', 'No answer', 'Invalid Lead', 'Lost']] },
                  { $in: ['$disposition', ['No answer', 'Switched off', 'Busy', 'Not Connected', 'Wrong Number']] }
                ]
              },
              0,
              1
            ]
          }
        },
        notConnectedCalls: {
          $sum: {
            $cond: [
              {
                $or: [
                  { $in: ['$status', ['Not Connected', 'Call Not Connected', 'Wrong Number', 'Rejected', 'Busy', 'Switched off', 'No answer', 'Invalid Lead', 'Lost']] },
                  { $in: ['$disposition', ['No answer', 'Switched off', 'Busy', 'Not Connected', 'Wrong Number']] }
                ]
              },
              1,
              0
            ]
          }
        },
        todaysCalls: {
          $sum: {
            $cond: [{ $gte: ['$effDate', todayStart] }, 1, 0]
          }
        },
        avgDuration: { $avg: '$duration' }
      }
    });

    const [kpisResult, chartRows, convResult] = await Promise.all([
      Lead.aggregate(kpisPipeline),
      User.aggregate(chartPipeline),
      Call.aggregate(conversionPipeline)
    ]);

    const kpis = kpisResult[0] || {};
    const convRow = convResult[0] || {};

    const connected = convRow.connectedCalls || 0;
    const notConnected = convRow.notConnectedCalls || 0;
    const totalCalls = connected + notConnected;
    const todaysCalls = convRow.todaysCalls || 0;
    const avgTalkTime = Math.round(convRow.avgDuration || 0);
    const assigned = kpis.assignedLeads || 0;
    const converted = kpis.assignedConvertedLeads || 0;
    const conversionRate = assigned > 0 ? parseFloat(((converted / assigned) * 100).toFixed(1)) : 0.0;
    const teamDailyTarget = chartRows.reduce((acc, r) => acc + (r.dailyCallTarget || 50), 0);
    const targetProgressPct = teamDailyTarget > 0 ? Math.min(100, Math.round((todaysCalls / teamDailyTarget) * 100)) : 0;

    kpis.todaysCalls = todaysCalls;
    kpis.teamDailyTarget = teamDailyTarget;
    kpis.targetProgressPct = targetProgressPct;
    kpis.conversionRate = conversionRate;

    const sortedByClosed = [...chartRows].sort((a, b) => (b.closed || 0) - (a.closed || 0) || (b.interested || 0) - (a.interested || 0));
    const sortedByInterested = [...chartRows].sort((a, b) => (b.interested || 0) - (a.interested || 0));
    const sortedByActivity = [...chartRows].sort(
      (a, b) => ((b.closed || 0) + (b.interested || 0) + (b.followUps || 0)) - ((a.closed || 0) + (a.interested || 0) + (a.followUps || 0))
    );

    res.json({
      kpis,
      performanceChart: chartRows,
      conversionAnalytics: {
        connectedCalls: connected,
        notConnectedCalls: notConnected,
        totalCalls,
        todaysCalls,
        conversionRate,
        avgTalkTime
      },
      leaderboard: sortedByClosed.slice(0, 5).map((r, i) => ({
        rank: i + 1,
        name: r.telecallerName,
        interested: r.interested || 0,
        converted: r.closed || 0,
        followUps: r.followUps || 0
      })),
      rankings: {
        topCloser: sortedByClosed[0]?.telecallerName || 'N/A',
        topTelecaller: sortedByInterested[0]?.telecallerName || 'N/A',
        topPerformer: sortedByActivity[0]?.telecallerName || 'N/A'
      }
    });

  } catch (error) {
    console.error('Admin dashboard error:', error);
    res.status(500).json({ error: 'Failed to generate dashboard data' });
  }
});

// 1.5. Team Leader Dashboard Stats & Leaderboard (RBAC: Team Leader only sees own team, Admin can see any team)
router.get('/team-leader-dashboard', authenticateToken, async (req, res) => {
  try {
    if (req.user.role === 'telecaller') {
      return res.status(403).json({ error: 'Forbidden: Team Leader or Admin access required' });
    }

    let teamLeaderId = req.user.id;
    if (req.user.role === 'admin' && req.query.team_leader_id) {
      teamLeaderId = req.query.team_leader_id;
    }

    const tlDoc = await User.findById(teamLeaderId).lean();
    if (!tlDoc) return res.status(404).json({ error: 'Team Leader not found' });

    const teamTelecallers = await User.find({
      $or: [
        { team_leader_id: teamLeaderId },
        { team: tlDoc.team, role: 'telecaller' }
      ]
    }).select('name employee_id mobile shift_status daily_call_target').lean();

    const telecallerIds = teamTelecallers.map(t => t._id);
    const allMemberIds = [tlDoc._id, ...telecallerIds];

    const teamLeadsFilter = {
      $or: [
        { assigned_team_leader: tlDoc._id },
        { assigned_to: { $in: allMemberIds } }
      ]
    };

    const { startDate, endDate } = req.query;
    const dateOr = buildLeadDateOrCondition(startDate, endDate);
    const scopedTeamLeadsFilter = dateOr ? { $and: [teamLeadsFilter, dateOr] } : teamLeadsFilter;

    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    const todayEnd = new Date();
    todayEnd.setHours(23, 59, 59, 999);
    const clientDate = req.query.clientDate || new Date().toISOString().split('T')[0];

    const [leadsList, teamCalls, teamFollowups] = await Promise.all([
      Lead.find(scopedTeamLeadsFilter).select('response_time_seconds sla_breached assigned_to status call_attempts business_type').lean(),
      Call.find({ $or: [{ caller: { $in: allMemberIds } }, { caller_id: { $in: allMemberIds } }] }).lean(),
      Followup.find({
        $or: [{ caller: { $in: allMemberIds } }, { telecaller_id: { $in: allMemberIds } }],
        completed: { $ne: true },
        status: { $ne: 'completed' }
      }).lean()
    ]);

    const teamTotalLeads = leadsList.length;
    let newLeads = 0;
    let freshLeads = 0;
    let assignedLeads = 0;
    let uncontactedLeads = 0;
    let interestedLeads = 0;
    let qualifiedLeads = 0;
    let followUpLeads = 0;
    let callbackLeads = 0;
    let convertedLeads = 0;
    let notConnectedLeads = 0;
    let lostLeads = 0;
    let distributorInterestedLeads = 0;
    let traderInterestedLeads = 0;
    let validResponseSum = 0;
    let validResponseCount = 0;

    for (const l of leadsList) {
      const st = l.status || '';
      if (l.assigned_to) assignedLeads++;
      if (['New', 'Fresh Lead', 'Fresh Inquiry'].includes(st)) freshLeads++;
      if (['New', 'Fresh Lead', 'Assigned'].includes(st)) newLeads++;
      if ((l.call_attempts || 0) <= 0) uncontactedLeads++;
      if (['Interested', 'DSS Interested', 'RSS Interested', 'SS Interested', 'Qualified', 'Demo Scheduled', 'Demo/Meeting Scheduled'].includes(st)) interestedLeads++;
      if (st === 'Qualified') qualifiedLeads++;
      if (['Follow Up', 'Follow-up Required', 'Follow-up'].includes(st)) followUpLeads++;
      if (['Callback', 'Callback Scheduled'].includes(st)) callbackLeads++;
      if (['Converted', 'Closed'].includes(st)) convertedLeads++;
      if (['Not Connected', 'Call Not Connected', 'No answer', 'Switched off', 'Busy'].includes(st)) notConnectedLeads++;
      if (['Lost', 'Not Interested', 'Rejected', 'Invalid Lead', 'Duplicate Lead'].includes(st)) lostLeads++;
      if (st === 'Distributor Interested' || l.business_type === 'Distributor') distributorInterestedLeads++;
      if (st === 'Trader Interested' || ['Trader', 'Retailer', 'Wholesaler'].includes(l.business_type)) traderInterestedLeads++;
      if (l.response_time_seconds && l.response_time_seconds > 0) {
        validResponseSum += l.response_time_seconds;
        validResponseCount++;
      }
    }

    const avgResponseTimeMin = validResponseCount > 0
      ? Math.round(validResponseSum / validResponseCount / 60)
      : 8;

    let todayFollowupsCount = 0;
    let overdueFollowupsCount = 0;
    teamFollowups.forEach(f => {
      const fDate = f.date || (f.scheduled_date ? new Date(f.scheduled_date).toISOString().split('T')[0] : '');
      if (!fDate) return;
      if (fDate === clientDate) todayFollowupsCount++;
      else if (fDate < clientDate) overdueFollowupsCount++;
    });

    const totalCalls = teamCalls.length;
    let connectedCalls = 0;
    let notConnectedCalls = 0;
    let durationSum = 0;
    let todaysCalls = 0;

    teamCalls.forEach(c => {
      const isUnc = ['Not Connected', 'Call Not Connected', 'Wrong Number', 'Rejected', 'Busy', 'Switched off', 'No answer', 'Invalid Lead', 'Lost'].includes(c.status) ||
        ['No answer', 'Switched off', 'Busy', 'Not Connected', 'Wrong Number'].includes(c.disposition);
      if (c.status === 'completed' || (!isUnc && (c.duration > 0 || c.status))) {
        connectedCalls++;
      } else {
        notConnectedCalls++;
      }
      durationSum += (c.duration || 0);
      const cDate = c.start_time || c.createdAt || c.created_at;
      if (cDate && new Date(cDate) >= todayStart && new Date(cDate) <= todayEnd) {
        todaysCalls++;
      }
    });

    const avgTalkTime = totalCalls > 0 ? Math.round(durationSum / totalCalls) : 0;
    const teamDailyTarget = teamTelecallers.reduce((acc, t) => acc + (t.daily_call_target || 50), 0);
    const targetProgressPct = teamDailyTarget > 0 ? Math.min(100, Math.round((todaysCalls / teamDailyTarget) * 100)) : 0;
    const conversionRate = teamTotalLeads > 0 ? parseFloat(((convertedLeads / teamTotalLeads) * 100).toFixed(1)) : 0;

    const leaderboard = teamTelecallers.map(tc => {
      const tcIdStr = tc._id.toString();
      const tcCalls = teamCalls.filter(c => (c.caller || c.caller_id)?.toString() === tcIdStr);
      const tcConnected = tcCalls.filter(c => c.status === 'completed' || (c.duration && c.duration > 0)).length;
      const tcLeads = leadsList.filter(l => l.assigned_to?.toString() === tcIdStr);
      const tcFresh = tcLeads.filter(l => ['Assigned', 'New', 'Fresh Lead'].includes(l.status)).length;
      const tcFollowUps = tcLeads.filter(l => ['Follow Up', 'Follow-up Required', 'Callback'].includes(l.status)).length;
      const tcInterested = tcLeads.filter(l => ['Interested', 'Distributor Interested', 'Trader Interested', 'DSS Interested', 'RSS Interested', 'SS Interested', 'Qualified'].includes(l.status)).length;
      const tcNotConn = tcLeads.filter(l => ['Not Connected', 'Call Not Connected'].includes(l.status)).length;
      const tcConverted = tcLeads.filter(l => ['Converted', 'Closed'].includes(l.status)).length;
      const tcRate = tcLeads.length > 0 ? parseFloat(((tcConverted / tcLeads.length) * 100).toFixed(1)) : 0;

      return {
        id: tc._id,
        name: tc.name,
        employee_id: tc.employee_id,
        mobile: tc.mobile,
        shift_status: tc.shift_status || 'Clocked In',
        daily_call_target: tc.daily_call_target || 50,
        calls: tcCalls.length,
        connected: tcConnected,
        freshLeads: tcFresh,
        followUps: tcFollowUps,
        interested: tcInterested,
        notConnected: tcNotConn,
        converted: tcConverted,
        totalLeads: tcLeads.length,
        conversionRate: tcRate
      };
    });

    leaderboard.sort((a, b) => b.converted - a.converted || b.connected - a.connected || b.calls - a.calls);
    leaderboard.forEach((item, idx) => { item.rank = idx + 1; });

    const performanceChart = leaderboard.map(item => ({
      telecallerName: item.name,
      freshLeads: item.freshLeads,
      followUps: item.followUps,
      interested: item.interested,
      notConnected: item.notConnected,
      closed: item.converted
    }));

    const topByInterested = [...leaderboard].sort((a, b) => b.interested - a.interested);
    const topByCalls = [...leaderboard].sort((a, b) => b.calls - a.calls);

    res.json({
      teamLeader: {
        id: tlDoc._id,
        name: tlDoc.name,
        email: tlDoc.email,
        mobile: tlDoc.mobile,
        team: tlDoc.team,
        employee_id: tlDoc.employee_id
      },
      kpis: {
        teamTotalLeads,
        totalLeads: teamTotalLeads,
        freshLeads,
        assignedLeads,
        newLeads,
        uncontactedLeads,
        followUpLeads,
        callbackLeads,
        todayFollowupsCount,
        overdueFollowupsCount,
        totalCalls,
        connectedCalls,
        notConnectedCalls,
        todaysCalls,
        interestedLeads,
        qualifiedLeads,
        convertedLeads,
        closedLeads: convertedLeads,
        notConnectedLeads,
        lostLeads,
        distributorInterestedLeads,
        traderInterestedLeads,
        conversionRate,
        avgFirstResponseTimeMinutes: avgResponseTimeMin,
        teamDailyTarget,
        targetProgressPct
      },
      performanceChart,
      conversionAnalytics: {
        connectedCalls,
        notConnectedCalls,
        totalCalls,
        conversionRate,
        avgTalkTime
      },
      rankings: {
        topCloser: leaderboard[0]?.name || 'N/A',
        topTelecaller: topByInterested[0]?.name || 'N/A',
        topPerformer: topByCalls[0]?.name || 'N/A'
      },
      leaderboard,
      telecallers: teamTelecallers.map(t => ({
        id: t._id,
        name: t.name,
        employee_id: t.employee_id,
        mobile: t.mobile,
        daily_call_target: t.daily_call_target,
        shift_status: t.shift_status
      }))
    });
  } catch (err) {
    console.error('Team Leader dashboard error:', err);
    res.status(500).json({ error: err.message });
  }
});

// 2. Telecaller Dashboard Stats (My Dashboard) - Comprehensive 12-Metric Engine (Requirement 1)
router.get('/telecaller-dashboard', authenticateToken, async (req, res) => {
  try {
    const callerId = req.user.id;
    const callerObjectId = new mongoose.Types.ObjectId(callerId);

    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);

    const clientDate = req.query.todayDate || new Date().toISOString().split('T')[0];

    const kpisPipeline = [
      { $match: { assigned_to: callerObjectId } },
      {
        $group: {
          _id: null,
          assignedLeads: { $sum: 1 },
          todayAssignedLeads: {
            $sum: {
              $cond: [
                {
                  $or: [
                    { $gte: ['$assigned_at', startOfToday] },
                    { $gte: ['$createdAt', startOfToday] }
                  ]
                },
                1,
                0
              ]
            }
          },
          newUncontactedLeads: {
            $sum: {
              $cond: [
                {
                  $or: [
                    { $eq: ['$call_attempts', 0] },
                    { $in: ['$status', ['New', 'Fresh Lead', 'Assigned', 'Fresh Inquiry']] }
                  ]
                },
                1,
                0
              ]
            }
          },
          freshLeads: { $sum: { $cond: [{ $in: ['$status', ['New', 'Fresh Lead', 'Assigned', 'Fresh Inquiry']] }, 1, 0] } },
          followUps: { $sum: { $cond: [{ $in: ['$status', ['Follow Up', 'Follow-up Required', 'Callback Scheduled']] }, 1, 0] } },
          interested: {
            $sum: {
              $cond: [
                {
                  $in: [
                    '$status',
                    [
                      'Interested', 'Qualified', 'Demo/Meeting Scheduled',
                      'Payment Pending', 'Distributor Interested', 'Trader Interested',
                      'DSS Interested', 'RSS Interested', 'SS Interested'
                    ]
                  ]
                },
                1,
                0
              ]
            }
          },
          callbackLeads: { $sum: { $cond: [{ $in: ['$status', ['Callback', 'Callback Scheduled']] }, 1, 0] } },
          notConnected: { $sum: { $cond: [{ $in: ['$status', ['Not Connected', 'Call Not Connected', 'Busy', 'Wrong Number']] }, 1, 0] } },
          closed: { $sum: { $cond: [{ $in: ['$status', ['Closed', 'Converted']] }, 1, 0] } },
          lostLeads: { $sum: { $cond: [{ $in: ['$status', ['Lost', 'Not Interested', 'Rejected', 'Duplicate Lead', 'Invalid Lead']] }, 1, 0] } },
          distributorInterested: { $sum: { $cond: [{ $eq: ['$status', 'Distributor Interested'] }, 1, 0] } },
          traderInterested: { $sum: { $cond: [{ $eq: ['$status', 'Trader Interested'] }, 1, 0] } },
          totalContactedLeads: {
            $sum: {
              $cond: [{ $gt: ['$call_attempts', 0] }, 1, 0]
            }
          },
          totalResponseTimeSec: {
            $sum: {
              $cond: [
                { $and: [{ $ne: ['$response_time_seconds', null] }, { $gt: ['$response_time_seconds', 0] }] },
                '$response_time_seconds',
                0
              ]
            }
          },
          leadsWithResponseTime: {
            $sum: {
              $cond: [
                { $and: [{ $ne: ['$response_time_seconds', null] }, { $gt: ['$response_time_seconds', 0] }] },
                1,
                0
              ]
            }
          }
        }
      }
    ];

    // Execute all independent DB queries in a single parallel round-trip
    const [kpisResult, allCallerCalls, allPendingFollowups, userDoc] = await Promise.all([
      Lead.aggregate(kpisPipeline),
      Call.find({ $or: [{ caller: callerObjectId }, { caller_id: callerObjectId }] })
        .populate('lead', 'name mobile lead_id')
        .sort({ start_time: -1, createdAt: -1, created_at: -1 })
        .limit(100)
        .lean(),
      Followup.find({
        $or: [{ caller: callerObjectId }, { telecaller_id: callerObjectId }],
        completed: { $ne: true },
        status: { $ne: 'completed' }
      })
        .populate('lead', 'name mobile city priority lead_id product_interest')
        .sort({ date: 1, scheduled_date: 1, time: 1 })
        .lean(),
      User.findById(callerId)
        .select('shift_status daily_call_target daily_conversion_target on_leave max_lead_limit employee_id team name')
        .lean()
    ]);

    const kpis = kpisResult[0] || {};

    // Hydrate any legacy seeded calls/followups missing populated `lead`
    const missingLeadIds = new Set();
    allCallerCalls.slice(0, 6).forEach(c => { if (!c.lead && c.lead_id) missingLeadIds.add(String(c.lead_id)); });
    allPendingFollowups.forEach(f => { if (!f.lead && f.lead_id) missingLeadIds.add(String(f.lead_id)); });
    let legacyLeadMap = new Map();
    if (missingLeadIds.size > 0) {
      const legacyLeads = await Lead.find({ _id: { $in: Array.from(missingLeadIds) } })
        .select('name mobile city priority lead_id product_interest')
        .lean();
      legacyLeadMap = new Map(legacyLeads.map(l => [String(l._id), l]));
    }

    // Calls breakdown (today + overall)
    let todaysCallsCount = 0;
    let connectedCalls = 0;
    let notConnectedCalls = 0;

    for (const c of allCallerCalls) {
      const cTime = c.start_time || c.createdAt || c.created_at;
      const isToday = cTime && new Date(cTime) >= startOfToday;
      if (isToday) todaysCallsCount++;

      const dur = c.duration || 0;
      const st = (c.status || '').toLowerCase();
      const disp = (c.disposition || '').toLowerCase();
      const isConnected =
        dur > 0 ||
        st === 'completed' ||
        st.includes('connect') ||
        st.includes('interest') ||
        disp.includes('connect') ||
        disp.includes('interest') ||
        st.includes('qualified') ||
        st.includes('converted') ||
        st.includes('closed');

      if (isToday || allCallerCalls.length <= 20) {
        if (isConnected) connectedCalls++;
        else notConnectedCalls++;
      }
    }

    // Followup counts & normalized due list
    let todayFollowupsCount = 0;
    let overdueFollowupsCount = 0;
    const dueFollowups = [];

    for (const f of allPendingFollowups) {
      const fDate = f.date || (f.scheduled_date ? new Date(f.scheduled_date).toISOString().split('T')[0] : '');
      const fTime = f.time || (f.scheduled_date ? new Date(f.scheduled_date).toTimeString().slice(0, 5) : '10:00');
      if (!fDate) continue;
      if (fDate === clientDate) todayFollowupsCount++;
      else if (fDate < clientDate) overdueFollowupsCount++;

      if (fDate <= clientDate && dueFollowups.length < 8) {
        const leadDoc = f.lead || (f.lead_id ? legacyLeadMap.get(String(f.lead_id)) : null);
        dueFollowups.push({
          ...f,
          date: fDate,
          time: fTime,
          lead: leadDoc?._id || f.lead_id || f.lead,
          lead_id: leadDoc?.lead_id || '',
          lead_name: leadDoc?.name || 'Lead',
          lead_mobile: leadDoc?.mobile || '',
          lead_city: leadDoc?.city || '',
          lead_priority: leadDoc?.priority || 'Normal',
          lead_product: leadDoc?.product_interest || '',
          isOverdue: fDate < clientDate,
          id: f._id
        });
      }
    }

    const dailyCallTarget = userDoc?.daily_call_target || 50;
    const dailyConversionTarget = userDoc?.daily_conversion_target || 5;
    const targetProgressPct = Math.min(100, Math.round((todaysCallsCount / dailyCallTarget) * 100));

    const totalAssigned = kpis.assignedLeads || 0;
    const convertedCount = kpis.closed || 0;
    const conversionPercentage = totalAssigned > 0
      ? Number(((convertedCount / totalAssigned) * 100).toFixed(1))
      : 0;

    let leadResponseTimeMinutes = 12;
    if (kpis.leadsWithResponseTime > 0) {
      leadResponseTimeMinutes = Math.max(1, Math.round((kpis.totalResponseTimeSec / kpis.leadsWithResponseTime) / 60));
    }

    const mappedActivities = allCallerCalls.slice(0, 6).map(a => {
      const leadDoc = a.lead || (a.lead_id ? legacyLeadMap.get(String(a.lead_id)) : null);
      return {
        ...a,
        lead_name: leadDoc?.name || 'Customer',
        lead_mobile: leadDoc?.mobile || '',
        lead_id: leadDoc?.lead_id || '',
        id: a._id
      };
    });

    res.json({
      kpis: {
        assignedLeads: totalAssigned,
        todayAssignedLeads: kpis.todayAssignedLeads || 0,
        newUncontactedLeads: kpis.newUncontactedLeads || 0,
        freshLeads: kpis.freshLeads || 0,
        todayFollowupsCount,
        overdueFollowupsCount,
        followUps: kpis.followUps || 0,
        connectedCalls,
        notConnectedCalls,
        interestedLeads: kpis.interested || 0,
        interested: kpis.interested || 0,
        convertedLeads: convertedCount,
        closed: convertedCount,
        lostLeads: kpis.lostLeads || 0,
        todaysCallsCount,
        dailyCallTarget,
        dailyConversionTarget,
        targetProgressPct,
        leadResponseTimeMinutes,
        conversionPercentage,
        shiftStatus: userDoc?.shift_status || 'Clocked In',
        employeeId: userDoc?.employee_id || '',
        team: userDoc?.team || 'North Region Sales',
        onLeave: Boolean(userDoc?.on_leave)
      },
      recentActivities: mappedActivities,
      todaysFollowups: dueFollowups
    });
  } catch (error) {
    console.error('Telecaller dashboard error:', error);
    res.status(500).json({ error: 'Failed to generate dashboard data' });
  }
});

function buildReportRows(reportType, { leads, calls, callersList, conversionLeads }) {
  const fmtIso = (d) => (d ? new Date(d).toISOString() : '');
  const toMin = (sec) => (sec && sec > 0 ? Math.round(sec / 60) : 0);

  if (reportType === 'lead_assignment') {
    const fields = ['lead_id', 'name', 'mobile', 'city', 'status', 'assigned_to', 'assigned_mobile', 'assigned_team', 'assigned_at', 'response_time_min', 'sla_breached', 'call_attempts', 'call_disposition'];
    const rows = leads.map(l => ({
      lead_id: l.lead_id || '',
      name: l.name || '',
      mobile: l.mobile || '',
      city: l.city || '',
      status: l.status || '',
      assigned_to: l.assigned_to?.name || 'Unassigned',
      assigned_mobile: l.assigned_to?.mobile || '',
      assigned_team: l.assigned_team || l.assigned_to?.team || '',
      assigned_at: fmtIso(l.assigned_at || getEffectiveLeadDate(l)),
      response_time_min: toMin(l.response_time_seconds),
      sla_breached: Boolean(l.sla_breached),
      call_attempts: l.call_attempts || 0,
      call_disposition: l.call_disposition || ''
    }));
    return { fields, rows };
  }

  if (reportType === 'telecaller_performance') {
    const fields = ['employee_id', 'telecaller_name', 'mobile', 'team', 'shift_status', 'daily_call_target', 'assigned_leads', 'fresh_leads', 'interested_leads', 'followup_leads', 'closed_leads', 'not_connected_leads', 'total_calls', 'connected_calls', 'not_connected_calls', 'total_talk_time_sec', 'avg_talk_time_sec', 'conversion_rate_pct'];
    const rows = callersList.map(tc => {
      const tcId = String(tc._id);
      const tcLeads = leads.filter(l => String(l.assigned_to?._id || l.assigned_to || '') === tcId);
      const tcCalls = calls.filter(c => String(c._callerDoc?._id || c.caller?._id || c.caller || c.caller_id || '') === tcId);

      const assignedCount = tcLeads.length;
      const freshCount = tcLeads.filter(l => FRESH_STATUSES.includes(l.status)).length;
      const interestedCount = tcLeads.filter(l => INTERESTED_STATUSES.includes(l.status)).length;
      const followupCount = tcLeads.filter(l => FOLLOWUP_STATUSES.includes(l.status)).length;
      const closedCount = tcLeads.filter(l => CLOSED_STATUSES.includes(l.status)).length;
      const notConnLeadsCount = tcLeads.filter(l => NOT_CONNECTED_CALL_STATUSES.includes(l.status)).length;

      const connectedCallsCount = tcCalls.filter(c => !isCallNotConnected(c)).length;
      const notConnectedCallsCount = tcCalls.length - connectedCallsCount;
      const totalTalkSec = tcCalls.reduce((sum, c) => sum + (Number(c.duration) || 0), 0);
      const avgTalkSec = tcCalls.length > 0 ? Math.round(totalTalkSec / tcCalls.length) : 0;
      const convRate = assignedCount > 0 ? Number(((closedCount / assignedCount) * 100).toFixed(1)) : 0;

      return {
        employee_id: tc.employee_id || '',
        telecaller_name: tc.name || '',
        mobile: tc.mobile || '',
        team: tc.team || '',
        shift_status: tc.shift_status || 'Clocked In',
        daily_call_target: tc.daily_call_target || 50,
        assigned_leads: assignedCount,
        fresh_leads: freshCount,
        interested_leads: interestedCount,
        followup_leads: followupCount,
        closed_leads: closedCount,
        not_connected_leads: notConnLeadsCount,
        total_calls: tcCalls.length,
        connected_calls: connectedCallsCount,
        not_connected_calls: notConnectedCallsCount,
        total_talk_time_sec: totalTalkSec,
        avg_talk_time_sec: avgTalkSec,
        conversion_rate_pct: convRate
      };
    });
    return { fields, rows };
  }

  if (reportType === 'call_report') {
    const fields = ['call_date', 'telecaller_name', 'employee_id', 'lead_id', 'lead_name', 'lead_mobile', 'call_status', 'disposition', 'duration_seconds', 'notes'];
    const rows = calls.map(c => ({
      call_date: fmtIso(c._callDate),
      telecaller_name: c._callerDoc?.name || 'Telecaller',
      employee_id: c._callerDoc?.employee_id || '',
      lead_id: c._leadDoc?.lead_id || '',
      lead_name: c._leadDoc?.name || 'Lead',
      lead_mobile: c._leadDoc?.mobile || '',
      call_status: c.status || '',
      disposition: c.disposition || '',
      duration_seconds: Number(c.duration) || 0,
      notes: c.notes || ''
    }));
    return { fields, rows };
  }

  if (reportType === 'conversion_report') {
    const fields = ['lead_id', 'name', 'mobile', 'city', 'state', 'business_type', 'product_interest', 'status', 'call_disposition', 'priority', 'score', 'assigned_to', 'call_attempts', 'response_time_min', 'created_at'];
    const rows = conversionLeads.map(l => ({
      lead_id: l.lead_id || '',
      name: l.name || '',
      mobile: l.mobile || '',
      city: l.city || '',
      state: l.state || '',
      business_type: l.business_type || '',
      product_interest: l.product_interest || '',
      status: l.status || '',
      call_disposition: l.call_disposition || '',
      priority: l.priority || '',
      score: l.score ?? 0,
      assigned_to: l.assigned_to?.name || 'Unassigned',
      call_attempts: l.call_attempts || 0,
      response_time_min: toMin(l.response_time_seconds),
      created_at: fmtIso(getEffectiveLeadDate(l))
    }));
    return { fields, rows };
  }

  if (reportType === 'daily_leads') {
    const fields = ['lead_id', 'name', 'mobile', 'city', 'state', 'business_type', 'product_interest', 'lead_source', 'campaign_name', 'priority', 'score', 'status', 'assigned_to', 'call_attempts', 'created_at'];
    const rows = leads.map(l => ({
      lead_id: l.lead_id || '',
      name: l.name || '',
      mobile: l.mobile || '',
      city: l.city || '',
      state: l.state || '',
      business_type: l.business_type || '',
      product_interest: l.product_interest || '',
      lead_source: l.lead_source || '',
      campaign_name: l.campaign_name || '',
      priority: l.priority || '',
      score: l.score ?? 0,
      status: l.status || '',
      assigned_to: l.assigned_to?.name || 'Unassigned',
      call_attempts: l.call_attempts || 0,
      created_at: fmtIso(getEffectiveLeadDate(l))
    }));
    return { fields, rows };
  }

  // Default: full_crm_backup
  const fields = ['lead_id', 'name', 'mobile', 'alternate_mobile', 'email', 'city', 'state', 'business_type', 'product_interest', 'lead_source', 'campaign_name', 'status', 'call_disposition', 'priority', 'score', 'assigned_to', 'assigned_team', 'call_attempts', 'response_time_seconds', 'sla_breached', 'remarks', 'created_at'];
  const rows = leads.map(l => ({
    lead_id: l.lead_id || '',
    name: l.name || '',
    mobile: l.mobile || '',
    alternate_mobile: l.alternate_mobile || '',
    email: l.email || '',
    city: l.city || '',
    state: l.state || '',
    business_type: l.business_type || '',
    product_interest: l.product_interest || '',
    lead_source: l.lead_source || '',
    campaign_name: l.campaign_name || '',
    status: l.status || '',
    call_disposition: l.call_disposition || '',
    priority: l.priority || '',
    score: l.score ?? 0,
    assigned_to: l.assigned_to?.name || 'Unassigned',
    assigned_team: l.assigned_team || l.assigned_to?.team || '',
    call_attempts: l.call_attempts || 0,
    response_time_seconds: l.response_time_seconds || 0,
    sla_breached: Boolean(l.sla_breached),
    remarks: l.remarks || '',
    created_at: fmtIso(getEffectiveLeadDate(l))
  }));
  return { fields, rows };
}

// 2.5 Filtered Reports Summary Counts
router.get('/summary', authenticateToken, async (req, res) => {
  try {
    const { startDate, endDate, status } = req.query;
    const { leads, calls, callersList, conversionLeads } = await gatherReportDataset({
      reqUser: req.user,
      startDate,
      endDate,
      status
    });

    const assignedLeads = leads.filter(l => Boolean(l.assigned_to)).length;
    const interestedLeads = leads.filter(l => INTERESTED_STATUSES.includes(l.status)).length;
    const followUpLeads = leads.filter(l => FOLLOWUP_STATUSES.includes(l.status)).length;
    const closedLeads = leads.filter(l => CLOSED_STATUSES.includes(l.status)).length;
    const connectedCalls = calls.filter(c => !isCallNotConnected(c)).length;

    res.json({
      totalLeads: leads.length,
      assignedLeads,
      interestedLeads,
      followUpLeads,
      closedLeads,
      totalCalls: calls.length,
      connectedCalls,
      telecallersCount: callersList.length,
      conversionLeadsCount: conversionLeads.length,
      reportCounts: {
        daily_leads: leads.length,
        lead_assignment: leads.length,
        telecaller_performance: callersList.length,
        call_report: calls.length,
        conversion_report: conversionLeads.length,
        full_crm_backup: leads.length
      }
    });
  } catch (err) {
    console.error('Reports summary error:', err);
    res.status(500).json({ error: err.message || 'Failed to compute report summary' });
  }
});

// 3. Export Reports in CSV or JSON Format
router.get('/export', authenticateToken, async (req, res) => {
  try {
    const { startDate, endDate, status, reportType = 'full_crm_backup', format = 'csv' } = req.query;
    const dataset = await gatherReportDataset({
      reqUser: req.user,
      startDate,
      endDate,
      status
    });

    const { fields, rows } = buildReportRows(reportType, dataset);

    if (String(format).toLowerCase() === 'json') {
      return res.json({
        reportType,
        count: rows.length,
        fields,
        rows
      });
    }

    const csv = jsonToCsv(rows, fields);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${reportType}_export_${Date.now()}.csv"`);
    res.status(200).send(csv);
  } catch (err) {
    console.error('Report export error:', err);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/reports/my-reports
router.get('/my-reports', authenticateToken, async (req, res) => {
  try {
    const callerId = new mongoose.Types.ObjectId(req.user.id);
    
    const clientStartDateStr = req.query.startDate || new Date().toISOString().split('T')[0];
    const clientEndDateStr = req.query.endDate || new Date().toISOString().split('T')[0];
    
    const startDate = new Date(clientStartDateStr);
    startDate.setHours(0, 0, 0, 0);
    
    const endDate = new Date(clientEndDateStr);
    endDate.setHours(23, 59, 59, 999);

    const pipeline = [
      {
        $addFields: {
          effCaller: { $ifNull: ['$caller', '$caller_id'] },
          effStart: { $ifNull: ['$start_time', { $ifNull: ['$createdAt', '$created_at'] }] }
        }
      },
      { $match: { effCaller: callerId, effStart: { $gte: startDate, $lte: endDate } } },
      {
        $group: {
          _id: null,
          totalCalls: { $sum: 1 },
          connectedCalls: {
            $sum: {
              $cond: [
                {
                  $or: [
                    { $gt: ['$duration', 0] },
                    { $eq: ['$status', 'completed'] },
                    {
                      $in: [
                        '$status',
                        ['Connected', 'Interested', 'Follow Up', 'Follow-up Required', 'Callback', 'Qualified', 'Converted', 'Closed', 'Demo/Meeting Scheduled']
                      ]
                    }
                  ]
                },
                1,
                0
              ]
            }
          },
          unconnectedCalls: {
            $sum: {
              $cond: [
                {
                  $and: [
                    { $eq: ['$duration', 0] },
                    {
                      $in: [
                        '$status',
                        ['Not Connected', 'Call Not Connected', 'No answer', 'Switched off', 'Busy', 'Wrong Number']
                      ]
                    }
                  ]
                },
                1,
                0
              ]
            }
          },
          totalCallTime: { $sum: '$duration' },
          avgCallDuration: { $avg: '$duration' },
          firstCallTime: { $min: '$effStart' }
        }
      }
    ];

    const kpisPipeline = [
      { $match: { assigned_to: callerId } },
      {
        $group: {
          _id: null,
          totalAssigned: { $sum: 1 },
          followUps: { $sum: { $cond: [{ $in: ['$status', ['Follow Up', 'Follow-up Required', 'Callback']] }, 1, 0] } },
          interested: { $sum: { $cond: [{ $in: ['$status', ['Interested', 'Qualified', 'Demo/Meeting Scheduled', 'Payment Pending', 'Distributor Interested', 'Trader Interested', 'DSS Interested', 'RSS Interested', 'SS Interested']] }, 1, 0] } },
          callbackLeads: { $sum: { $cond: [{ $in: ['$status', ['Callback', 'Callback Scheduled']] }, 1, 0] } },
          notConnectedLeads: { $sum: { $cond: [{ $in: ['$status', ['Not Connected', 'Call Not Connected', 'Busy', 'Wrong Number']] }, 1, 0] } },
          closed: { $sum: { $cond: [{ $in: ['$status', ['Closed', 'Converted']] }, 1, 0] } },
          lostLeads: { $sum: { $cond: [{ $in: ['$status', ['Lost', 'Not Interested', 'Rejected', 'Duplicate Lead', 'Invalid Lead']] }, 1, 0] } },
          distributorInterested: { $sum: { $cond: [{ $eq: ['$status', 'Distributor Interested'] }, 1, 0] } },
          traderInterested: { $sum: { $cond: [{ $eq: ['$status', 'Trader Interested'] }, 1, 0] } }
        }
      }
    ];

    const [result, kpisResult] = await Promise.all([
      Call.aggregate(pipeline),
      Lead.aggregate(kpisPipeline)
    ]);

    const callStats = result[0] || {
      totalCalls: 0,
      connectedCalls: 0,
      unconnectedCalls: 0,
      totalCallTime: 0,
      avgCallDuration: 0,
      firstCallTime: null
    };
    const leadStats = kpisResult[0] || {};

    const assigned = leadStats.totalAssigned || 0;
    const closed = leadStats.closed || 0;
    const conversionRate = assigned > 0 ? Number(((closed / assigned) * 100).toFixed(1)) : 0;

    res.json({
      ...callStats,
      avgCallDuration: Math.round(callStats.avgCallDuration || 0),
      leadStats: {
        ...leadStats,
        conversionRate
      }
    });
  } catch (error) {
    console.error('My reports error:', error);
    res.status(500).json({ error: 'Failed to generate my reports data' });
  }
});

module.exports = router;
