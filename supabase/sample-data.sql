-- Made-up parts, jobs and one technician to try the app with.
-- Remove them later in the app: Admin > Setup > Clear sample data.
-- Does nothing if any parts already exist.
do $$
declare v_tech uuid; j1 uuid; j2 uuid; r record; b uuid;
begin
  if exists (select 1 from stock.items) then raise notice 'Parts already exist, so no sample data was added.'; return; end if;
  insert into stock.techs (name, is_sample) values ('Sample Technician', true) returning id into v_tech;
  insert into stock.jobs (job_no, name, is_sample) values ('SAMPLE-101', 'Sample office retrofit', true) returning id into j1;
  insert into stock.jobs (job_no, name, is_sample) values ('SAMPLE-102', 'Sample school chiller plant', true) returning id into j2;
  insert into stock.jobs (job_no, name, is_sample) values ('SAMPLE-103', 'Sample clinic VAV upgrade', true);

  for r in select * from (values
    ('SEN-001','Duct temp sensor, 10k Type II, 8 in','Sensors','A-01','ea',24,8),
    ('SEN-002','Room temp sensor, wall plate','Sensors','A-01','ea',31,10),
    ('SEN-003','Immersion temp sensor with well','Sensors','A-02','ea',6,6),
    ('SEN-004','Duct humidity sensor, 4-20 mA','Sensors','A-02','ea',9,4),
    ('SEN-005','Differential pressure transducer, 0-5 in WC','Sensors','A-03','ea',3,5),
    ('SEN-006','Room CO2 sensor','Sensors','A-03','ea',11,4),
    ('REL-001','Relay in a box, 24 VAC coil','Relays and power','B-01','ea',42,15),
    ('REL-002','Current switch, split core','Relays and power','B-01','ea',18,10),
    ('REL-003','Transformer, 120 to 24 VAC, 50 VA','Relays and power','B-02','ea',14,6),
    ('REL-004','Terminal block, DIN mount','Relays and power','B-02','ea',160,50),
    ('ACT-001','Damper actuator, spring return, 24 V','Actuators','C-01','ea',7,4),
    ('ACT-002','Damper actuator, non spring return, 24 V','Actuators','C-01','ea',12,4),
    ('ACT-003','Control valve with actuator, 1/2 in','Actuators','C-02','ea',1,3),
    ('CTL-001','VAV controller','Controllers','D-01','ea',9,4),
    ('CTL-002','Expansion I/O module','Controllers','D-01','ea',4,2),
    ('WIR-001','Cable, 18/2 shielded plenum','Wire','E-01','ft',2500,1000),
    ('WIR-002','MS/TP cable, 22 AWG low capacitance','Wire','E-01','ft',1000,1000),
    ('WIR-003','Cat6 plenum cable','Wire','E-02','ft',3000,1000)
  ) as v(stock_no,name,category,location,unit,qty,min_qty) loop
    insert into stock.items (stock_no,name,category,location,unit,min_qty,is_sample)
    values (r.stock_no,r.name,r.category,r.location,r.unit,r.min_qty,true);
    perform stock.move((select id from stock.items where stock_no = r.stock_no), 'receive', r.qty, gen_random_uuid(), null, null, 'Sample starting quantity');
  end loop;

  b := gen_random_uuid();
  perform stock.move((select id from stock.items where stock_no='SEN-001'),'take',-4,b,j1,v_tech);
  perform stock.move((select id from stock.items where stock_no='REL-001'),'take',-6,b,j1,v_tech);
  perform stock.move((select id from stock.items where stock_no='WIR-001'),'take',-250,b,j1,v_tech);
  b := gen_random_uuid();
  perform stock.move((select id from stock.items where stock_no='SEN-003'),'take',-2,b,j2,v_tech);
  perform stock.move((select id from stock.items where stock_no='ACT-003'),'take',-1,b,j2,v_tech);
  perform stock.move((select id from stock.items where stock_no='REL-001'),'return',2,gen_random_uuid(),j1,v_tech);
end $$;
